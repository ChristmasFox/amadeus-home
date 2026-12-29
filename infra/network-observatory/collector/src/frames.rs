use crate::Metrics;
use std::{
    collections::{BTreeMap, VecDeque},
    io::{Error, Read},
};

#[derive(Default)]
pub(crate) struct Window {
    chains: BTreeMap<u64, VecDeque<(f64, f64)>>,
    now: f64,
}
impl Window {
    pub(crate) fn push(&mut self, chain: u64, time: f64, ms: f64) -> bool {
        if !time.is_finite() || time < self.now || !(0.01..60000.0).contains(&ms) {
            return false;
        }

        if !self.chains.contains_key(&chain) && self.chains.len() >= 12 {
            self.chains
                .retain(|_, frames| frames.back().is_some_and(|(t, _)| time - t <= 10.));
            if self.chains.len() >= 12 {
                return false;
            }
        }
        let frames = self.chains.entry(chain).or_default();
        while frames.len() >= 16384 || frames.front().is_some_and(|(t, _)| time - t > 10.) {
            frames.pop_front();
        }
        frames.push_back((time, ms));
        self.now = time;
        true
    }
    pub(crate) fn report(&self, age: f64) -> Metrics {
        let now = self.now + age;
        let mut out = Metrics::new();
        let Some((n, frames)) = self
            .chains
            .values()
            .map(|frames| {
                (
                    frames
                        .iter()
                        .rev()
                        .take_while(|(t, _)| now - t <= 2.)
                        .count(),
                    frames,
                )
            })
            .max_by_key(|(n, _)| *n)
        else {
            return out;
        };
        if n < 2 {
            return out;
        }
        let mean = frames.iter().rev().take(n).map(|(_, ms)| ms).sum::<f64>() / n as f64;
        out.insert("present_frame_time_ms", mean);
        out.insert("present_fps", 1000. / mean);
        let mut times: Vec<_> = frames
            .iter()
            .filter(|(t, _)| now - t <= 10.)
            .map(|(_, ms)| *ms)
            .collect();
        if times.len() >= 100 {
            times.sort_unstable_by(f64::total_cmp);
            let slow = times.len().div_ceil(100);
            out.insert(
                "present_frame_p99_ms",
                times[(times.len() * 99).div_ceil(100) - 1],
            );
            out.insert(
                "present_low_fps",
                1000. * slow as f64 / times[times.len() - slow..].iter().sum::<f64>(),
            );
        }
        out
    }
}

pub fn replay(input: impl Read, pid: u32) -> std::io::Result<Metrics> {
    let mut window = Window::default();
    read_frames(input, pid, |chain, time, ms| {
        window.push(chain, time, ms);
    })?;
    Ok(window.report(0.0))
}

// The v1 fields used here are ASCII. Some Windows pipe writers emit UTF-16LE.
struct WideCsv<R>(R, Option<u8>);
impl<R: Read> Read for WideCsv<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let n = self.0.read(buf)?;
            if n == 0 {
                if self.1.is_some() && !buf.is_empty() {
                    return Err(Error::other("incomplete UTF-16 data"));
                }
                return Ok(0);
            }
            let mut written = 0;
            for i in 0..n {
                if let Some(lo) = self.1.take() {
                    buf[written] = if buf[i] == 0 && lo.is_ascii() {
                        lo
                    } else {
                        b'?'
                    };
                    written += 1;
                } else {
                    self.1 = Some(buf[i]);
                }
            }
            if written > 0 {
                return Ok(written);
            }
        }
    }
}

pub(crate) fn read_frames(
    mut input: impl Read,
    pid: u32,
    mut push: impl FnMut(u64, f64, f64),
) -> std::io::Result<()> {
    let mut first = [0; 2];
    input.read_exact(&mut first)?;
    let mut wide;
    let mut narrow;
    let reader: &mut dyn Read = if first == [0xff, 0xfe] || first[1] == 0 {
        let prefix = if first[1] == 0 { &first[..] } else { &[] };
        wide = WideCsv(prefix.chain(input), None);
        &mut wide
    } else {
        narrow = first.as_slice().chain(input);
        &mut narrow
    };
    let mut csv = csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(reader);
    let header = csv.headers()?;
    let col = |name: &str| {
        header
            .iter()
            .position(|s| s.eq_ignore_ascii_case(name))
            .ok_or_else(|| Error::other("missing PresentMon v1 column"))
    };
    let process = col("ProcessID")?;
    let chain = col("SwapChainAddress")?;
    let time = col("TimeInSeconds")?;
    let interval = col("MsBetweenPresents")?;
    let mut record = csv::ByteRecord::new();
    while csv.read_byte_record(&mut record)? {
        let field = |i: usize| std::str::from_utf8(&record[i]).unwrap_or_default();
        if field(process).parse() != Ok(pid) {
            continue;
        }
        let addr = field(chain);
        let addr = addr
            .strip_prefix("0x")
            .or_else(|| addr.strip_prefix("0X"))
            .unwrap_or(addr);
        if let (Ok(id), Ok(t), Ok(ms)) = (
            u64::from_str_radix(addr, 16),
            field(time).parse(),
            field(interval).parse(),
        ) {
            push(id, t, ms);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const HEADER: &str = "Application,ProcessID,SwapChainAddress,TimeInSeconds,MsBetweenPresents\n";
    #[test]
    fn isolated_game_and_swapchain() {
        let mut data = HEADER.to_owned();
        for i in 0..100 {
            let ms = if i == 99 { 50 } else { 10 };
            data += &format!("\"private,name\",42,0xA,{},{ms}\n", i as f64 / 100.);
        }
        data += "x,42,0xB,1,70\nx,77,0xA,2,900\nx,42,0xA,3,NaN\n";
        let r = replay(data.as_bytes(), 42).unwrap();
        assert_eq!(r["present_low_fps"], 20.);
        assert_eq!(r["present_frame_p99_ms"], 10.);
        assert_eq!(r["present_frame_time_ms"], 10.4);
        assert_eq!(r.len(), 4);
    }
    #[test]
    fn presentmon_pipe_wide_csv() {
        let text = format!("{HEADER}例,1,0x4,0,20\nx,1,0x4,1,20\n");
        for bom in ["", "\u{feff}"] {
            let bytes: Vec<_> = format!("{bom}{text}")
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect();
            assert_eq!(replay(bytes.as_slice(), 1).unwrap()["present_fps"], 50.);
        }
    }
    #[test]
    fn live_stream_expires_without_new_frames() {
        let mut window = Window::default();
        assert!(window.push(1, 0.1, 10.));
        assert!(window.push(1, 0.2, 10.));
        assert_eq!(window.report(0.5)["present_fps"], 100.);
        assert!(!window.push(1, 1.9, f64::NAN));
        assert!(!window.push(1, 1.9, f64::MIN_POSITIVE));
        assert!(window.report(2.1).is_empty());
        assert!(window.push(1, 5., 8.));
        assert!(window.report(0.).is_empty());
    }
    #[test]
    fn stale_frames_do_not_affect_recent_fps() {
        let data = format!("{HEADER}x,1,1,0,400\nx,1,1,12,8\nx,1,1,13,8\n");
        let r = replay(data.as_bytes(), 1).unwrap();
        assert_eq!(r["present_fps"], 125.);
        assert!(!r.contains_key("present_low_fps"));
        assert!(replay("other\n".as_bytes(), 1).is_err());
    }
}
