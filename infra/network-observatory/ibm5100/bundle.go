package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const rustExe = "amadeus-collector.exe"
const pmExe = "PresentMon-2.6.1-x64.exe"
const pmSHA = "809c339627136cb618b1c702a330045614d90bed42a9a4c74f0d817d8142845a"
const componentDir = "Components-v3"
const cpuService = "AmadeusCpuSensors"
const cpuExe = cpuService + ".exe"
const driverExe = "PawnIO_setup.exe"
const driverSHA = "a3a46226c5e2824f4cdd42be0eecbabfc672c86f7889710f5ab1e6ad385b47a0"

//go:embed components.stub
var componentData []byte
var componentsSHA string

func componentFiles(blob []byte, sum string) ([]*zip.File, error) {
	files, err := readBundle(blob, sum)
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		if f.Name == rustExe {
			return files, nil
		}
	}
	return nil, errors.New("缺少 Rust 采集器")
}

func readBundle(blob []byte, sum string) ([]*zip.File, error) {
	if fmt.Sprintf("%x", sha256.Sum256(blob)) != sum {
		return nil, errors.New("组件包校验失败")
	}
	z, err := zip.NewReader(bytes.NewReader(blob), int64(len(blob)))
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool)
	var total uint64
	for _, f := range z.File {
		name := strings.ToLower(f.Name)
		if !filepath.IsLocal(f.Name) || strings.ContainsAny(name, "\\/:") || !f.Mode().IsRegular() ||
			!(strings.HasSuffix(name, ".dll") || f.Name == rustExe || f.Name == pmExe || f.Name == driverExe || f.Name == cpuExe || f.Name == cpuExe+".config") ||
			seen[name] || f.UncompressedSize64 > 10<<20 {
			return nil, errors.New("组件文件异常")
		}
		total += f.UncompressedSize64
		seen[name] = true
	}
	for _, key := range []string{pmExe, driverExe, cpuExe, cpuExe + ".config", "LibreHardwareMonitorLib.dll"} {
		if !seen[strings.ToLower(key)] || total > 32<<20 {
			return nil, errors.New("组件不完整")
		}
	}
	return z.File, nil
}

func extractComponents(dir string, files []*zip.File) error {
	for _, file := range files {
		reader, err := file.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(filepath.Join(dir, file.Name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0755)
		if err != nil {
			reader.Close()
			return err
		}
		_, err = io.Copy(out, reader)
		if err = errors.Join(err, reader.Close(), out.Sync(), out.Close()); err != nil {
			return err
		}
	}
	return nil
}

// A v3.0 upgrade can retire the extra original DLLs only if the entire set
// and all SHA-256 digests match. Never remove unrelated files by extension.
func oldLibraries(dir string, names []string) bool {
	const previous = "aeb0b25180c2ce248d46f8e86b72f1876b4fa50063858636c989a0e93bf9c998"
	if len(names) != 14 {
		return false
	}
	sort.Strings(names)
	h := sha256.New()
	for _, name := range names {
		if !filepath.IsLocal(name) || filepath.Base(name) != name || !strings.HasSuffix(name, ".dll") {
			return false
		}
		path := filepath.Join(dir, name)
		st, err := os.Lstat(path)
		if err != nil || !st.Mode().IsRegular() || st.Size() > 10<<20 {
			return false
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return false
		}
		fmt.Fprintf(h, "%s=%x\n", name, sha256.Sum256(b))
	}
	return fmt.Sprintf("%x", h.Sum(nil)) == previous
}
