use crate::Metrics;
use crate::sample::*;
use std::{
    ptr::{null, null_mut},
    time::Instant,
};
use windows_sys::{
    Wdk::Graphics::Direct3D::*,
    Win32::{
        Foundation::{FILETIME, LUID},
        NetworkManagement::IpHelper::*,
        System::{Performance::*, SystemInformation::*, Threading::GetSystemTimes},
    },
};

struct Query {
    handle: PDH_HQUERY,
    cpu: PDH_HCOUNTER,
    engines: PDH_HCOUNTER,
    memory: PDH_HCOUNTER,
}
impl Drop for Query {
    fn drop(&mut self) {
        unsafe {
            PdhCloseQuery(self.handle);
        }
    }
}
impl Query {
    fn open() -> Option<Self> {
        let mut handle = null_mut();
        if unsafe { PdhOpenQueryW(null(), 0, &mut handle) } != 0 {
            return None;
        }
        let add = |path: &str| {
            let name: Vec<_> = path.encode_utf16().chain([0]).collect();
            let mut h = null_mut();
            if unsafe { PdhAddEnglishCounterW(handle, name.as_ptr(), 0, &mut h) } == 0 {
                h
            } else {
                null_mut()
            }
        };
        Some(Self {
            handle,
            cpu: add(r"\Processor Information(*)\% Processor Time"),
            engines: add(r"\GPU Engine(*)\Utilization Percentage"),
            memory: add(r"\GPU Adapter Memory(*)\Dedicated Usage"),
        })
    }
    fn sample(&self, out: &mut Metrics) {
        if unsafe { PdhCollectQueryData(self.handle) } != 0 {
            return;
        }
        rows(self.cpu, |name, n| {
            if !name.contains('_') {
                let peak = out.entry("cpu_busiest_percent").or_default();
                *peak = peak.max(n.min(100.0));
            }
        });
        let mut cards = Adapters::default();
        rows(self.engines, |name, n| cards.engine(name, n));
        rows(self.memory, |name, n| cards.memory(name, n));
        for (&id, gpu) in &mut cards.0 {
            sensors(id, gpu)
        }
        cards.report(out);
    }
}

fn rows(h: PDH_HCOUNTER, mut consume: impl FnMut(&str, f64)) {
    if h.is_null() {
        return;
    }
    let mut size = 0;
    let mut count = 0;
    let flags = PDH_FMT_DOUBLE;
    if unsafe { PdhGetFormattedCounterArrayW(h, flags, &mut size, &mut count, null_mut()) }
        != PDH_MORE_DATA
    {
        return;
    }
    if size == 0 || size > 16 * 1024 * 1024 {
        return;
    }
    // PDH returns aligned records followed by the UTF-16 names in one allocation.
    // A newly created GPU context can grow the wildcard array between calls.
    size = (size + 16384).min(16 * 1024 * 1024);
    let mut buf = vec![0u64; (size as usize).div_ceil(8)];
    let base = buf.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
    if unsafe { PdhGetFormattedCounterArrayW(h, flags, &mut size, &mut count, base) } != 0 {
        return;
    }
    let bytes = buf.len() * 8;
    if count as usize > bytes / size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>() {
        return;
    }
    for row in unsafe { std::slice::from_raw_parts(base, count as usize) } {
        if row.FmtValue.CStatus > 1 {
            continue;
        }
        let n = unsafe { row.FmtValue.Anonymous.doubleValue };
        if !n.is_finite() || n < 0.0 {
            continue;
        }
        let offset = row.szName.addr().wrapping_sub(base.addr());
        if offset >= bytes || offset % 2 != 0 {
            continue;
        }
        let text = unsafe {
            std::slice::from_raw_parts(
                buf.as_ptr().cast::<u16>().add(offset / 2),
                (bytes - offset) / 2,
            )
        };
        if let Some(end) = text.iter().position(|&c| c == 0) {
            let mut name = String::from_utf16_lossy(&text[..end]);
            name.make_ascii_lowercase();
            consume(&name, n);
        }
    }
}

fn sensors(id: u64, gpu: &mut Gpu) {
    let mut adapter = D3DKMT_OPENADAPTERFROMLUID {
        AdapterLuid: LUID {
            HighPart: (id >> 32) as i32,
            LowPart: id as u32,
        },
        hAdapter: 0,
    };
    if unsafe { D3DKMTOpenAdapterFromLuid(&mut adapter) } != 0 {
        return;
    }
    let handle = adapter.hAdapter;
    let mut memory = D3DKMT_SEGMENTSIZEINFO::default();
    let mut perf = D3DKMT_ADAPTER_PERFDATA::default();
    let mut query = D3DKMT_QUERYADAPTERINFO {
        hAdapter: handle,
        Type: KMTQAITYPE_GETSEGMENTSIZE,
        pPrivateDriverData: std::ptr::from_mut(&mut memory).cast(),
        PrivateDriverDataSize: size_of_val(&memory) as u32,
    };
    if unsafe { D3DKMTQueryAdapterInfo(&mut query) } == 0 {
        gpu.capacity = memory.DedicatedVideoMemorySize
    }
    query.Type = KMTQAITYPE_ADAPTERPERFDATA;
    query.pPrivateDriverData = std::ptr::from_mut(&mut perf).cast();
    query.PrivateDriverDataSize = size_of_val(&perf) as u32;
    if unsafe { D3DKMTQueryAdapterInfo(&mut query) } == 0 {
        gpu.temperature = perf.Temperature;
        gpu.rpm = perf.FanRPM;
    }
    unsafe {
        D3DKMTCloseAdapter(&D3DKMT_CLOSEADAPTER { hAdapter: handle });
    }
}

fn times() -> Option<Times> {
    let [mut idle, mut kernel, mut user] = [FILETIME::default(); 3];
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let ticks = |t: FILETIME| ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64;
    Some(Times {
        idle: ticks(idle),
        kernel: ticks(kernel),
        user: ticks(user),
    })
}

fn network(out: &mut Metrics) -> Option<Link> {
    let mut row = MIB_IF_ROW2::default();
    if unsafe { GetBestInterface(0, &mut row.InterfaceIndex) } != 0
        || unsafe { GetIfEntry2(&mut row) } != 0
        || row.OperStatus != 1
    {
        return None;
    }
    out.insert(
        "network_errors_total",
        row.InErrors as f64 + row.OutErrors as f64,
    );
    out.insert(
        "network_discards_total",
        row.InDiscards as f64 + row.OutDiscards as f64,
    );
    Some(Link {
        index: row.InterfaceIndex,
        received: row.InOctets,
        sent: row.OutOctets,
    })
}

pub struct Sampler {
    query: Option<Query>,
    cpu: Option<Times>,
    link: Option<(Link, Instant)>,
    warmed: bool,
}
impl Sampler {
    pub fn new() -> Self {
        Self {
            query: Query::open(),
            cpu: None,
            link: None,
            warmed: false,
        }
    }
    pub fn hardware(&mut self) -> Metrics {
        let mut out = Metrics::new();
        let now = times();
        if let (Some(t), Some(previous)) = (now, self.cpu)
            && let Some(busy) = t.busy(previous)
        {
            out.insert("cpu_busy_percent", busy);
        }
        self.cpu = now;
        let mut memory = MEMORYSTATUSEX {
            dwLength: size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        if unsafe { GlobalMemoryStatusEx(&mut memory) } != 0
            && memory.ullTotalPhys >= memory.ullAvailPhys
        {
            out.insert("memory_total_bytes", memory.ullTotalPhys as f64);
            out.insert("memory_available_bytes", memory.ullAvailPhys as f64);
            out.insert(
                "memory_used_bytes",
                (memory.ullTotalPhys - memory.ullAvailPhys) as f64,
            );
        }
        if let Some(query) = &self.query {
            query.sample(&mut out);
            if self.warmed && !out.contains_key("gpu_busy_percent") && !query.engines.is_null() {
                // Re-sample live counters once. Never carry previous frame values forward.
                std::thread::sleep(std::time::Duration::from_millis(150));
                let mut retry = Metrics::new();
                query.sample(&mut retry);
                if retry.contains_key("gpu_busy_percent") {
                    out.retain(|key, _| !key.starts_with("gpu_"));
                    out.extend(retry.into_iter().filter(|(key, _)| key.starts_with("gpu_")));
                }
            }
            self.warmed = true;
        }
        out
    }

    pub fn read(&mut self) -> Metrics {
        let mut out = self.hardware();
        let next = network(&mut out).map(|link| (link, Instant::now()));
        if let (Some((link, t)), Some((prev, before))) = (&next, &self.link)
            && let Some((rx, tx)) = link.rates(prev, t.duration_since(*before).as_secs_f64())
        {
            out.insert("network_receive_bps", rx);
            out.insert("network_send_bps", tx);
        }
        self.link = next;
        out
    }
}
