package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const loginKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run"
const loginName = "AmadeusGameMetricsDesktop"

func configureLogin(target string, enable bool) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, loginKey, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	command := "\"" + target + "\" desktop"
	previous, _, err := k.GetStringValue(loginName)
	if err != nil && !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	if err == nil && !strings.EqualFold(previous, command) {
		return errors.New("同名登录项属于其他程序，已保留原设置")
	}
	if enable {
		return k.SetStringValue(loginName, command)
	}
	if err == nil {
		return k.DeleteValue(loginName)
	}
	return nil
}

func startDesktop(target string) error {
	cmd := exec.Command(target, "desktop")
	cmd.Dir = filepath.Dir(target)
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

type shellExecuteInfo struct {
	size, mask                    uint32
	hwnd                          windows.HWND
	verb, file, params, directory *uint16
	show                          int32
	instance, idlist, class, key  uintptr
	hotkey                        uint32
	icon                          uintptr
	process                       windows.Handle
}

func elevate(src, action string) (uint32, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err == nil {
		defer windows.CoUninitialize()
	}
	info := shellExecuteInfo{mask: 0x40 | 0x100, verb: utf("runas"), file: utf(src), params: utf("--apply " + action), show: windows.SW_SHOWNORMAL}
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, err := windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW").Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return 1, err
	}
	if info.process == 0 {
		return 1, errors.New("无法获取安装结果")
	}
	defer windows.CloseHandle(info.process)
	if _, err = windows.WaitForSingleObject(info.process, windows.INFINITE); err != nil {
		return 1, err
	}
	var result uint32
	err = windows.GetExitCodeProcess(info.process, &result)
	return result, err
}

func interactive(src, target string) error {
	if windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("请以日常游戏账号直接双击安装包。安装器会单独请求 UAC 授权，让登录助手始终保持普通权限。")
	}
	action := "install"
	if _, err := os.Stat(target); err == nil {
		same, err := isCurrent(src, target)
		if err != nil {
			return err
		}
		action = "update"
		if same {
			state := selfCheck().report(hasPawnIO())
			switch dialog("一体包 v3.2 已安装。\n\n"+state+"\n\n是　恢复登录助手自启，并在缺少 PawnIO 时提供单独的安装确认。\n否　进入卸载确认。\n取消　保留当前状态。", windows.MB_YESNOCANCEL|windows.MB_ICONQUESTION|windows.MB_DEFBUTTON3) {
			case 6:
				action = "repair"
			case 7:
				action = "remove"
				if dialog("卸载两个采集服务、登录助手和专用防火墙规则？\n\n单独安装的 PawnIO、个人日志和 games.txt 将保留。", windows.MB_YESNO|windows.MB_ICONWARNING|windows.MB_DEFBUTTON2) != 6 {
					return nil
				}
			default:
				return nil
			}
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if action == "install" || action == "update" {
		change := "安装 IBM-5100 一体监控？仅对专用网络中的 M204 (" + observer + ") 开放 TCP " + port + "。"
		if action == "update" {
			change = "更新 IBM-5100 监控？将短暂停止采集，保留原防火墙规则、服务账号和自动启动设置。"
		}
		prompt := change + "\n\n主服务以 LocalService 运行，每秒探测网关与公网参照 " + reference + "。登录助手以当前普通用户身份读取 AMD 指标、识别前台游戏。官方 PresentMon 通过 Windows 事件跟踪采集帧时间，不写逐帧日志。\n\nCPU 温度服务以 LocalSystem 开机启动，只使用本机管道。PawnIO 内核驱动另行确认。"
		prompt += "\n\nv3.2 仅向 M204 报告名单内游戏的固定编号，未知应用统一为 0。不会上传进程名、标题或路径。编号随本地指标保存，切出后显示最近一次帧率和采样时间。"
		if dialog(prompt, windows.MB_YESNO|windows.MB_ICONQUESTION|windows.MB_DEFBUTTON2) != 6 {
			return nil
		}
	}
	if action == "remove" || action == "update" {
		stopDesktop()
	}
	code, err := elevate(src, action)
	if err != nil || code != 0 {
		if action == "update" || action == "remove" {
			if _, e := os.Stat(filepath.Join(filepath.Dir(target), componentDir, cpuExe)); e == nil {
				startDesktop(target)
			}
		}
		if errors.Is(err, windows.ERROR_CANCELLED) {
			return nil
		}
		return err // the elevated copy reports its own errors
	}
	if action == "remove" {
		if err = configureLogin(target, false); err != nil {
			return err
		}
		dialog("监控服务、专用防火墙规则与当前账号的登录项已移除。PawnIO 如需卸载，请在 Windows 已安装的应用中单独处理。", windows.MB_ICONINFORMATION)
		return nil
	}
	same, err := isCurrent(src, target)
	if err != nil || !same {
		return errors.New("已安装文件校验失败，未设置登录启动")
	}
	if err = configureLogin(target, true); err != nil {
		return fmt.Errorf("服务已启用，登录项设置失败。%w", err)
	}
	if err = startDesktop(target); err != nil {
		return fmt.Errorf("登录项已添加，助手启动失败。%w", err)
	}
	driver := hasPawnIO()
	deadline := time.Now().Add(12 * time.Second)
	current := selfCheck()
	for !current.ready(driver) && time.Now().Before(deadline) {
		time.Sleep(500 * time.Millisecond)
		current = selfCheck()
	}
	note := "再次打开安装包可以查看状态、恢复登录项或卸载。"
	if !driver {
		note = "PawnIO 可以稍后通过本安装包单独确认。"
	}
	if driver && current["thermal_state"] != 2 {
		note = "若驱动向导要求重启，请按提示操作。"
	}
	dialog("已配置两项开机服务和当前账号的登录助手。\n\n"+current.report(driver)+"\n\n"+note+"\n进入全屏或无边框游戏后即可查看帧率，无需启用 AMD 日志。", windows.MB_ICONINFORMATION)
	return nil
}
