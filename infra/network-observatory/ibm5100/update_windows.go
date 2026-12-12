package main

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc/mgr"
)

func fileHash(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return nil, err
	}
	return h.Sum(nil), nil
}

func isCurrent(path, target string) (bool, error) {
	a, err := fileHash(path)
	if err != nil {
		return false, err
	}
	b, err := fileHash(target)
	return bytes.Equal(a, b), err
}

func checkedService(manager *mgr.Mgr, target string) (*mgr.Service, error) {
	s, err := manager.OpenService(serviceName)
	if err != nil {
		return nil, err
	}
	cfg, err := s.Config()
	if err != nil {
		s.Close()
		return nil, err
	}
	if (!strings.EqualFold(cfg.BinaryPathName, "\""+target+"\" service") && !strings.EqualFold(cfg.BinaryPathName, target+" service")) ||
		!strings.EqualFold(cfg.ServiceStartName, "NT AUTHORITY\\LocalService") {
		s.Close()
		return nil, errors.New("服务路径或账号和原版本不符，已停止操作。")
	}
	return s, nil
}

func stageCopy(src, dir string) (string, error) {
	in, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer in.Close()
	out, err := os.CreateTemp(dir, ".ibm5100-*.tmp")
	if err != nil {
		return "", err
	}
	_, err = io.Copy(out, in)
	if err = errors.Join(err, out.Sync(), out.Close()); err != nil {
		os.Remove(out.Name())
		return "", err
	}
	return out.Name(), nil
}

func replaceFile(src, dst string) error {
	var err error
	for i := 0; i < 25; i++ {
		err = windows.MoveFileEx(utf(src), utf(dst), windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
		if err == nil {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return err
}

func startChecked(s *mgr.Service) error { return startVerified(s, false) }
func startVerified(s *mgr.Service, requireCurrent bool) error {
	if err := s.Start(); err != nil {
		return err
	}
	for i := 0; i < 24; i++ {
		time.Sleep(500 * time.Millisecond)
		if probe := selfCheck(); probe.hardwareOK() && (!requireCurrent || probe["collector_build"] == buildNumber) {
			return nil
		}
	}
	return errors.New("服务自检未确认版本或 CPU、内存读数")
}

// Keep the existing SCM registration, ACLs, recovery policy and firewall rule.
// Both copies are staged under the administrator-owned Program Files directory.
func update(manager *mgr.Mgr, src, dst string) error {
	s, err := checkedService(manager, dst)
	if err != nil {
		return err
	}
	defer s.Close()
	dir := filepath.Dir(dst)
	for _, p := range []string{dir, dst} {
		attr, err := windows.GetFileAttributes(utf(p))
		if err != nil || attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return errors.New("原程序目录或文件异常，未修改。")
		}
	}
	next, err := stageCopy(src, dir)
	if err != nil {
		return err
	}
	defer os.Remove(next)
	old, err := stageCopy(dst, dir)
	if err != nil {
		return err
	}
	keep := false
	defer func() {
		if !keep {
			os.Remove(old)
		}
	}()
	if err = stopService(s); err != nil {
		return err
	}
	if err = replaceFile(next, dst); err != nil {
		return errors.Join(err, startChecked(s))
	}
	if err = installComponents(manager, dst, s); err == nil {
		return nil
	}
	if stopErr := stopService(s); stopErr != nil {
		keep = true
		return fmt.Errorf("更新后启动异常，旧程序保留于 %s。%w", old, errors.Join(err, stopErr))
	}
	if moveErr := replaceFile(old, dst); moveErr != nil {
		keep = true
		return fmt.Errorf("未能恢复旧版，原文件保留于 %s。%w", old, errors.Join(err, moveErr))
	}
	return fmt.Errorf("已恢复原程序。%w", errors.Join(err, startChecked(s)))
}
