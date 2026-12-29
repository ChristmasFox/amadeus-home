#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod app;
#[cfg(test)]
mod contract;
mod frames;
#[cfg(windows)]
mod https;
#[cfg(windows)]
mod identity;
#[cfg(any(windows, test))]
mod live;
#[cfg(any(windows, test))]
mod protocol;
#[cfg(any(windows, test))]
mod thermal;
type Metrics = std::collections::BTreeMap<&'static str, f64>;
#[cfg(any(windows, test))]
mod sample;
#[cfg(windows)]
mod windows;

fn main() -> std::io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [] => probe(),
        #[cfg(windows)]
        [mode] if mode == "--preview" => app::preview(),
        #[cfg(windows)]
        [mode]
            if matches!(
                mode.as_str(),
                "--installed" | "--background" | "--manage" | "--stop" | "--reset"
            ) =>
        {
            app::execute(mode)
        }
        [mode, id] if mode == "--replay" => {
            let pid = id
                .parse::<u32>()
                .ok()
                .filter(|&n| n != 0)
                .ok_or_else(|| std::io::Error::other("expected PID"))?;
            let metrics = frames::replay(std::io::stdin().lock(), pid)?;
            if metrics.is_empty() {
                return Err(std::io::Error::other("no frames"));
            }
            for (key, value) in metrics {
                println!("{key} {value}");
            }
            Ok(())
        }
        _ => Err(std::io::Error::other(
            "usage: amadeus-collector [--replay PID]",
        )),
    }
}

#[cfg(windows)]
fn probe() -> std::io::Result<()> {
    use std::{io::Write, thread, time::Duration};
    let mut sampler = windows::Sampler::new();
    let helper = thermal::helper::Helper::start().ok();
    sampler.read();
    let mut out = std::io::stdout().lock();
    for _ in 0..5 {
        thread::sleep(Duration::from_secs(2));
        let mut metrics = sampler.read();
        if let Some(helper) = &helper {
            helper.sample(&mut metrics)
        }
        if !metrics.contains_key("cpu_busy_percent") || !metrics.contains_key("memory_total_bytes")
        {
            return Err(std::io::Error::other("missing hardware counters"));
        }
        for (key, value) in metrics {
            writeln!(out, "{key} {value}")?;
        }
        writeln!(out)?;
        out.flush()?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn probe() -> std::io::Result<()> {
    eprintln!("Requires Windows x64");
    std::process::exit(1)
}
