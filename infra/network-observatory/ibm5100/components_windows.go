package main

import (
	"archive/zip"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func protectedPath(path string) error {
	attr, err := windows.GetFileAttributes(utf(path))
	if err != nil {
		return err
	}
	if attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("程序目录含重定向，已停止操作")
	}
	return nil
}

func knownComponents(path string, files []*zip.File, upgrading bool) error {
	if err := protectedPath(path); err != nil {
		return err
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	names := map[string]bool{}
	for _, f := range files {
		names[f.Name] = true
	}
	var extra []string
	for _, e := range entries {
		if !e.Type().IsRegular() || protectedPath(filepath.Join(path, e.Name())) != nil {
			return errors.New("组件目录含未识别的文件，已保留原内容")
		}
		if !names[e.Name()] {
			extra = append(extra, e.Name())
		}
	}
	if len(extra) > 0 && !(upgrading && oldLibraries(path, extra)) {
		return errors.New("组件目录含未识别的文件，已保留原内容")
	}
	return nil
}

func installedCPU(manager *mgr.Mgr, path string) (*mgr.Service, error) {
	worker, err := manager.OpenService(cpuService)
	if err != nil {
		return nil, err
	}
	cfg, err := worker.Config()
	if err != nil {
		worker.Close()
		return nil, err
	}
	if !(strings.EqualFold(cfg.BinaryPathName, "\""+path+"\"") || strings.EqualFold(cfg.BinaryPathName, path)) ||
		!strings.EqualFold(cfg.ServiceStartName, "LocalSystem") || cfg.StartType != mgr.StartAutomatic {
		worker.Close()
		return nil, errors.New("温度服务路径、账号或启动类型不符，已停止操作")
	}
	return worker, nil
}

func startCPU(worker *mgr.Service) error {
	if err := worker.Start(); err != nil {
		return err
	}
	for i := 0; i < 30; i++ {
		time.Sleep(250 * time.Millisecond)
		state, err := worker.Query()
		if err != nil {
			return err
		}
		if state.State == svc.Running {
			return nil
		}
		if state.State == svc.Stopped {
			break
		}
	}
	return errors.New("温度服务未能启动，请检查 Windows .NET Framework 4.8")
}

// Roll back all component changes before the outer transaction restores the
// previous main executable. The driver is only offered after this commits.
func installComponents(manager *mgr.Mgr, target string, mainService *mgr.Service) (err error) {
	files, err := componentFiles(componentData, componentsSHA)
	if err != nil {
		return err
	}
	dir := filepath.Dir(target)
	if err = protectedPath(dir); err != nil {
		return err
	}
	active := filepath.Join(dir, componentDir)
	cpuPath := filepath.Join(active, cpuExe)
	worker, err := installedCPU(manager, cpuPath)
	fresh := errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST)
	if !fresh && err != nil {
		return err
	}
	if !fresh {
		defer worker.Close()
	}
	if fresh {
		if _, e := os.Lstat(active); !os.IsNotExist(e) {
			return errors.New("发现未受管理的组件目录，保留原文件")
		}
	} else if err = knownComponents(active, files, true); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(dir, ".new-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err = extractComponents(stage, files); err != nil {
		return err
	}
	previous := stage + ".previous"
	if !fresh {
		if err = stopService(worker); err != nil {
			return err
		}
		if err = os.Rename(active, previous); err != nil {
			return errors.Join(err, startCPU(worker))
		}
	}
	replaced := false
	defer func() {
		if err == nil {
			if !fresh {
				os.RemoveAll(previous)
			}
			return
		}
		if replaced {
			if e := os.RemoveAll(active); e != nil {
				err = errors.Join(err, e)
				return
			}
		}
		if !fresh {
			if e := os.Rename(previous, active); e != nil {
				err = errors.Join(err, fmt.Errorf("原组件保留于 %s。%w", previous, e))
				return
			}
			err = errors.Join(err, startCPU(worker))
		}
	}()
	if err = os.Rename(stage, active); err != nil {
		return err
	}
	replaced = true
	if fresh {
		worker, err = manager.CreateService(cpuService, cpuPath, mgr.Config{
			DisplayName: "Amadeus Lab - CPU Sensors", StartType: mgr.StartAutomatic,
			Description:      "CPU temperature via LibreHardwareMonitor and PawnIO. Local pipe only.",
			ServiceStartName: "LocalSystem", ErrorControl: mgr.ErrorNormal,
		})
		if err != nil {
			return err
		}
		defer worker.Close()
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, stopService(worker))
			if fresh {
				err = errors.Join(err, worker.Delete())
			}
		}
	}()
	if fresh {
		if err = worker.SetRecoveryActions([]mgr.RecoveryAction{{Type: mgr.ServiceRestart, Delay: 15 * time.Second}, {Type: mgr.ServiceRestart, Delay: time.Minute}, {Type: mgr.ServiceRestart, Delay: 5 * time.Minute}}, 86400); err != nil {
			return err
		}
	}
	if err = startCPU(worker); err != nil {
		return err
	}
	return startVerified(mainService, true)
}

func hasPawnIO() bool {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PawnIO", registry.QUERY_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return false
	}
	defer k.Close()
	v, _, _ := k.GetStringValue("DisplayVersion")
	return v != ""
}

func signedDriver(file string) error {
	sum, err := fileHash(file)
	if err != nil || fmt.Sprintf("%x", sum) != driverSHA {
		return errComponent
	}
	data := &windows.WinTrustData{
		Size: uint32(unsafe.Sizeof(windows.WinTrustData{})), UIChoice: windows.WTD_UI_NONE,
		UnionChoice: windows.WTD_CHOICE_FILE, StateAction: windows.WTD_STATEACTION_VERIFY,
		FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(&windows.WinTrustFileInfo{Size: uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})), FilePath: utf(file)}),
	}
	err = windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
	data.StateAction = windows.WTD_STATEACTION_CLOSE
	windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
	return err
}

func offerDriver(target string) {
	if hasPawnIO() {
		return
	}
	if dialog("单独确认 CPU 温度驱动\n\n是否现在打开 PawnIO 官方安装向导？这是内核驱动，可能需要重启。请在官方向导中再次确认。游戏兼容性以游戏和反作弊厂商为准。\n\n选“否”会跳过驱动。监控和温度服务仍然自启，缺少传感器时 CPU 温度留空。", windows.MB_YESNO|windows.MB_ICONWARNING|windows.MB_DEFBUTTON2) != 6 {
		return
	}
	dir := filepath.Join(filepath.Dir(target), componentDir)
	path := filepath.Join(dir, driverExe)
	for _, p := range []string{filepath.Dir(target), dir, path} {
		if protectedPath(p) != nil {
			dialog("驱动路径异常，已跳过。", windows.MB_ICONERROR)
			return
		}
	}
	if err := signedDriver(path); err != nil {
		dialog("PawnIO 校验未通过，已跳过驱动。其他服务保持运行。\n"+err.Error(), windows.MB_ICONWARNING)
		return
	}
	cmd := exec.Command(path)
	cmd.Dir = dir
	if err := cmd.Run(); err != nil || !hasPawnIO() {
		dialog("未确认 PawnIO 安装完成。其他采集已启用，可稍后重新打开一体包。", windows.MB_ICONINFORMATION)
	}
}
