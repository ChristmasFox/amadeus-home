use crate::{
    https::Client,
    identity,
    live::Capture,
    protocol::{self, Dialog, State, Transport},
    thermal::helper::Helper,
    windows::Sampler,
};
use std::{
    fs::{self, File},
    io::Result,
    os::windows::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use windows_sys::{
    Win32::{System::Threading::CREATE_NO_WINDOW, UI::WindowsAndMessaging::*},
    core::w,
};

fn message(text: &str, style: u32) -> i32 {
    let wide: Vec<_> = text.encode_utf16().chain([0]).collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide.as_ptr(),
            w!("Amadeus Collector"),
            style,
        )
    }
}
struct Pairing;
impl Dialog for Pairing {
    fn show_code(&self, code: &str) -> bool {
        message(
            &format!(
                "设备码　{code}　（10 分钟有效）\n\n在 WhatsApp 主群里 @Kurisu，告诉她要绑定自己的电脑，并附上设备码。\n收到 Kurisu 的六位确认码后，点“确定”核对。\n\n可按 Ctrl+C 复制本窗口文字。"
            ),
            MB_OKCANCEL,
        ) == IDOK
    }
    fn confirm(&self, challenge: &str) -> bool {
        message(
            &format!(
                "确认码　{challenge}\n\n请核对 Kurisu 对你本人绑定请求的回复。若请求来自别人、号码不同或无法确定，请选“否”。\n\n确认绑定并开始上报吗？"
            ),
            MB_YESNO | MB_DEFBUTTON2,
        ) == IDYES
    }
}

fn lock(path: &Path) -> Result<File> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    file.try_lock()?;
    Ok(file)
}
fn stop(dir: &Path) -> Result<()> {
    fs::write(dir.join("stop"), [])?;
    let until = Instant::now() + Duration::from_secs(45);
    loop {
        match lock(&dir.join("worker.lock")) {
            Ok(_worker) => return fs::remove_file(dir.join("stop")),
            Err(e) if Instant::now() >= until => return Err(e),
            _ => thread::sleep(Duration::from_millis(100)),
        }
    }
}
fn start(dir: &Path) -> Result<()> {
    if dir.join("stop").try_exists()? {
        fs::remove_file(dir.join("stop"))?;
    }
    Command::new(std::env::current_exe()?)
        .arg("--background")
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}
fn wait(dir: &Path, seconds: u64) -> bool {
    for _ in 0..(seconds * 4) {
        if dir.join("stop").try_exists().unwrap_or(true) {
            return false;
        }
        thread::sleep(Duration::from_millis(250));
    }
    !dir.join("stop").try_exists().unwrap_or(true)
}
fn background(dir: &Path, path: &Path) -> Result<()> {
    let Ok(_worker) = lock(&dir.join("worker.lock")) else {
        return Ok(());
    };
    if !path.try_exists()? || !wait(dir, 0) {
        return Ok(());
    }
    let api = Client::new(&identity::load(path)?)?;
    let mut retry = 5;
    loop {
        match api.status() {
            Ok(State::Bound) => {}
            Ok(_) => return Ok(()),
            Err(_) => {
                if !wait(dir, retry) {
                    return Ok(());
                }
                retry = (retry * 2).min(120);
                continue;
            }
        }
        let mut hardware = Sampler::new();
        let mut game = Capture::new();
        let helper = Helper::start().ok();
        hardware.read();
        let mut due = Instant::now();
        while wait(dir, 2) {
            let mut metrics = hardware.read();
            game.sample(&mut metrics);
            if let Some(sensors) = &helper {
                sensors.sample(&mut metrics)
            }
            if Instant::now() >= due && metrics.contains_key("cpu_busy_percent") {
                if api.push(&metrics).is_err() {
                    break;
                }
                retry = 5;
                due = Instant::now() + Duration::from_secs(5);
            }
        }
        drop(game);
        drop(helper);
        if !wait(dir, retry) {
            return Ok(());
        }
        retry = (retry * 2).min(120);
    }
}

fn run(mode: &str) -> Result<()> {
    let dir = identity::directory()?;
    let path = dir.join("device.dpapi");
    if mode == "--background" {
        return background(&dir, &path);
    }
    let _manager = lock(&dir.join("manage.lock"))?;
    if mode == "--stop" {
        return stop(&dir);
    }
    if mode == "--reset" {
        stop(&dir)?;
        if path.try_exists()? {
            Client::new(&identity::load(&path)?)?.reset()?;
            fs::remove_file(path)?;
        }
        return Ok(());
    }
    let key = if path.try_exists()? {
        identity::load(&path)?
    } else {
        identity::create(&path)?
    };
    let api = Client::new(&key)?;
    let status = api.status();
    if mode == "--installed" && (status.is_err() || matches!(status, Ok(State::Bound))) {
        start(&dir)?;
        if matches!(status, Ok(State::Bound)) {
            return Ok(());
        }
    }
    if status? == State::Bound {
        start(&dir)?;
        if message(
            "这台电脑已经绑定，后台采集已启用。\n\n需要停止上报并解除绑定吗？",
            MB_YESNO | MB_DEFBUTTON2,
        ) == IDYES
        {
            stop(&dir)?;
            api.reset()?;
            fs::remove_file(path)?;
            message("已解绑并清除设备身份。", MB_OK);
        }
        return Ok(());
    }
    if message(
        "绑定后，登录 Windows 时会在后台运行。通过 HTTPS 上报 CPU、显卡、内存、网速、前台游戏编号和帧率。服务器仅保留最近一份读数，主群查询结果群内可见。\n\n不上传窗口标题、进程名或文件路径，不提供远程控制。可在开始菜单重新打开本程序解绑。\n\n要获取设备码吗？",
        MB_YESNO,
    ) == IDYES
    {
        if protocol::pair(&api, &Pairing)? {
            start(&dir)?;
            message("已绑定。现在可以在主群 @Kurisu 查询自己的电脑。", MB_OK);
        } else {
            message("未绑定。请重新打开采集器获取设备码。", MB_OK);
        }
    }
    Ok(())
}

pub fn execute(mode: &str) -> Result<()> {
    let result = run(mode);
    if result.is_err() && matches!(mode, "--manage" | "--installed") {
        message(
            "操作未完成。请检查网络连接，关闭其他采集器管理窗口后重试。",
            MB_OK | MB_ICONERROR,
        );
    }
    result
}

pub fn preview() -> Result<()> {
    let dir = identity::directory()?;
    let _manager = lock(&dir.join("manage.lock"))?;
    if message(
        "本地检测持续约 12 秒，不上传数据，不会启动游戏。若要检测帧率，请在点击确定后切回已运行的游戏。",
        MB_OKCANCEL,
    ) != IDOK
    {
        return Ok(());
    }
    let mut sampler = Sampler::new();
    let mut capture = Capture::new();
    let helper = Helper::start().ok();
    sampler.read();
    let mut data = crate::Metrics::new();
    for _ in 0..6 {
        thread::sleep(Duration::from_secs(2));
        data = sampler.read();
        capture.sample(&mut data);
        if let Some(sensor) = &helper {
            sensor.sample(&mut data)
        }
    }
    drop(capture);
    drop(helper);
    let mut report = String::from("本机读数（未上传）\n");
    for (key, label, unit) in [
        ("cpu_busy_percent", "CPU 负载", "%"),
        ("cpu_temperature_celsius", "CPU 温度", "°C"),
        ("cpu_power_watts", "CPU 功耗", "W"),
        ("gpu_busy_percent", "GPU 负载", "%"),
        ("gpu_temperature_celsius", "GPU 温度", "°C"),
        ("gpu_power_watts", "GPU 功耗", "W"),
        ("present_fps", "FPS", ""),
        ("present_low_fps", "1% Low", ""),
    ] {
        let value = data
            .get(key)
            .map(|v| format!("{v:.1} {unit}"))
            .unwrap_or_else(|| "暂无读数".to_string());
        report.push_str(&format!("\n{label}　{value}"));
    }
    message(&report, MB_OK);
    Ok(())
}
