package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const ruleName = "AmadeusGameMetrics-Private-M204"

func firewall(path string, add bool) error {
	sys, err := windows.GetSystemDirectory()
	if err != nil {
		return err
	}
	action := "delete"
	if add {
		action = "add"
	}
	args := []string{"advfirewall", "firewall", action, "rule", "name=" + ruleName, "dir=in", "program=" + path, "protocol=TCP", "localport=" + port}
	if add {
		args = append(args, "action=allow", "remoteip="+observer, "profile=private", "enable=yes", "edge=no")
	}
	cmd := exec.Command(filepath.Join(sys, "netsh.exe"), args...)
	cmd.SysProcAttr = &windows.SysProcAttr{HideWindow: true}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("防火墙规则 %s 操作失败 (%w)", ruleName, err)
	}
	return nil
}

func stopService(s *mgr.Service) error {
	state, err := s.Query()
	if err != nil {
		return err
	}
	if state.State == svc.Stopped {
		return nil
	}
	if _, err = s.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
		return err
	}
	for i := 0; i < 60; i++ {
		st, err := s.Query()
		if err != nil {
			return err
		}
		if st.State == svc.Stopped {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return errors.New("服务没有停止，保留原文件")
}
func removeFiles(target string) error {
	for i := 0; i < 25; i++ {
		err := os.Remove(target)
		if err == nil || os.IsNotExist(err) {
			return os.Remove(filepath.Dir(target))
		}
		time.Sleep(200 * time.Millisecond)
	}
	return errors.New("无法删除 " + target)
}
func install(manager *mgr.Mgr, src, dst string) (err error) {
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	if err = os.Mkdir(filepath.Dir(dst), 0755); err != nil {
		return fmt.Errorf("无法新建专用目录，未覆盖已有文件。%w", err)
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, removeFiles(dst))
		}
	}()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0755)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, f)
	err = errors.Join(err, out.Close())
	if err != nil {
		return err
	}
	s, err := manager.CreateService(serviceName, dst, mgr.Config{
		DisplayName: "Amadeus Lab - IBM-5100 Metrics", StartType: mgr.StartAutomatic,
		Description:      "Amadeus gaming telemetry for M204. No remote commands.",
		ServiceStartName: "NT AUTHORITY\\LocalService", ErrorControl: mgr.ErrorNormal,
	}, "service")
	if err != nil {
		return err
	}
	defer s.Close()
	defer func() {
		if err != nil {
			err = errors.Join(err, stopService(s), s.Delete())
		}
	}()
	if err = s.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 10 * time.Second},
		{Type: mgr.ServiceRestart, Delay: time.Minute},
		{Type: mgr.ServiceRestart, Delay: 5 * time.Minute},
	}, 86400); err != nil {
		return err
	}
	if err = s.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
		return err
	}
	if err = firewall(dst, true); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, firewall(dst, false))
		}
	}()
	return installComponents(manager, dst, s)
}
func selfCheck() localStatus {
	return readStatus("http://localhost:" + port + "/metrics")
}

func prepareLogDirectory() {
	root, err := windows.KnownFolderPath(windows.FOLDERID_PublicDocuments, 0)
	if err == nil && len(filepath.VolumeName(root)) == 2 {
		// Use inherited access only. Don't alter ACLs or existing contents.
		_ = os.Mkdir(filepath.Join(root, "IBM-5100"), 0755)
	}
}

func setup() error {
	src, err := os.Executable()
	if err != nil {
		return err
	}
	root, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		return err
	}
	target := filepath.Join(root, serviceName, serviceName+".exe")
	if strings.EqualFold(src, target) {
		return errors.New("请使用原安装包管理服务。")
	}
	if len(os.Args) == 1 {
		return interactive(src, target)
	}
	if len(os.Args) != 3 || os.Args[1] != "--apply" || !windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("需要确认管理员授权。")
	}
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	switch os.Args[2] {
	case "install":
		if err = install(manager, src, target); err != nil {
			return err
		}
	case "update-quiet":
		return update(manager, src, target)
	case "update":
		if err = update(manager, src, target); err != nil {
			return err
		}
	case "repair", "remove":
		same, err := isCurrent(src, target)
		if err != nil || !same {
			return errors.New("请使用当前安装版本的一体包")
		}
		s, err := checkedService(manager, target)
		if err != nil {
			return err
		}
		defer s.Close()
		dir := filepath.Dir(target)
		if err = protectedPath(dir); err != nil {
			return err
		}
		active := filepath.Join(dir, componentDir)
		files, err := componentFiles(componentData, componentsSHA)
		if err != nil {
			return err
		}
		if err = knownComponents(active, files, false); err != nil {
			return err
		}
		worker, err := installedCPU(manager, filepath.Join(active, cpuExe))
		if err != nil {
			return err
		}
		defer worker.Close()
		if os.Args[2] == "remove" {
			if err = stopService(s); err != nil {
				return err
			}
			if err = stopService(worker); err != nil {
				return errors.Join(err, startChecked(s))
			}
			if err = firewall(target, false); err != nil {
				return errors.Join(err, startChecked(s), startCPU(worker))
			}
			if err = worker.Delete(); err != nil {
				return errors.Join(err, firewall(target, true), startChecked(s), startCPU(worker))
			}
			if err = s.Delete(); err != nil {
				return errors.Join(err, firewall(target, true), startChecked(s))
			}
			for _, f := range files {
				if e := os.Remove(filepath.Join(active, f.Name)); e != nil && !os.IsNotExist(e) {
					return e
				}
			}
			if err = os.Remove(active); err != nil {
				return err
			}
			return removeFiles(target)
		}
		if state, e := s.Query(); e != nil {
			return e
		} else if state.State == svc.Stopped {
			if err = startChecked(s); err != nil {
				return err
			}
		}
		if state, e := worker.Query(); e != nil {
			return e
		} else if state.State == svc.Stopped {
			if err = startCPU(worker); err != nil {
				return err
			}
		}
	default:
		return errors.New("不支持的操作")
	}
	prepareLogDirectory()
	offerDriver(target)
	return nil
}
