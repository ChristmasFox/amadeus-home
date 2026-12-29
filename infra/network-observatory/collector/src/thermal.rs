use crate::Metrics;

fn parse(line: &str) -> Metrics {
    let mut fields = line.split_ascii_whitespace();
    let mut out = Metrics::new();
    for (name, limit) in [
        ("cpu_temperature_celsius", 150.),
        ("cpu_power_watts", 3000.),
        ("gpu_power_watts", 3000.),
    ] {
        let Some(value) = fields.next().and_then(|s| s.parse::<f64>().ok()) else {
            return Metrics::new();
        };
        if value > 0. && value <= limit {
            out.insert(name, value);
        }
    }
    if fields.next().is_some() {
        out.clear()
    }
    out
}

#[cfg(windows)]
pub mod helper {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Result},
        os::windows::process::CommandExt,
        process::{Child, Command, Stdio},
        sync::{Arc, Mutex},
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
    pub struct Helper {
        process: Child,
        latest: Arc<Mutex<(Instant, Metrics)>>,
    }
    impl Helper {
        pub fn start() -> Result<Self> {
            let path = std::env::current_exe()?
                .with_file_name("sensors")
                .join("AmadeusSensors.exe");
            let mut process = Command::new(&path)
                .current_dir(path.parent().unwrap())
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?;
            let stream = process.stdout.take().unwrap();
            let latest = Arc::new(Mutex::new((Instant::now(), Metrics::new())));
            let sink = latest.clone();
            thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    *sink.lock().unwrap() = (Instant::now(), parse(&line));
                }
            });
            Ok(Self { process, latest })
        }
        pub fn sample(&self, out: &mut Metrics) {
            let (time, values) = &*self.latest.lock().unwrap();
            if time.elapsed() <= Duration::from_secs(6) {
                out.extend(values)
            }
        }
    }
    impl Drop for Helper {
        fn drop(&mut self) {
            let _ = self.process.kill();
            let _ = self.process.wait();
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skip_missing_sensor_fields() {
        assert_eq!(
            parse("0 71.5 0"),
            Metrics::from([("cpu_power_watts", 71.5)])
        );
        for s in ["NaN -1 inf", "200 4000 4000", "0 1", "10 20 30 extra"] {
            assert!(parse(s).is_empty())
        }
    }
}
