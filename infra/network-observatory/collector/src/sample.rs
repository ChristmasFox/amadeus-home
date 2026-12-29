use crate::Metrics;
use std::collections::BTreeMap;

#[derive(Clone, Copy)]
pub struct Times {
    pub idle: u64,
    pub kernel: u64,
    pub user: u64,
}
impl Times {
    pub fn busy(self, last: Self) -> Option<f64> {
        let total = self
            .kernel
            .checked_sub(last.kernel)?
            .checked_add(self.user.checked_sub(last.user)?)?;
        let active = total.checked_sub(self.idle.checked_sub(last.idle)?)?;
        (total > 0).then_some(100.0 * active as f64 / total as f64)
    }
}

pub struct Link {
    pub index: u32,
    pub received: u64,
    pub sent: u64,
}
impl Link {
    pub fn rates(&self, last: &Self, seconds: f64) -> Option<(f64, f64)> {
        if self.index != last.index || !(seconds > 0.0 && seconds <= 5.0) {
            return None;
        }
        Some((
            self.received.checked_sub(last.received)? as f64 * 8.0 / seconds,
            self.sent.checked_sub(last.sent)? as f64 * 8.0 / seconds,
        ))
    }
}

#[derive(Default)]
pub struct Gpu {
    pub capacity: u64,
    pub temperature: u32,
    pub rpm: u32,
    used: Option<f64>,
    engines: BTreeMap<(u32, u32), f64>,
}
#[derive(Default)]
pub struct Adapters(pub BTreeMap<u64, Gpu>);

fn instance(name: &str) -> Option<(u64, &str)> {
    let (_, s) = name.split_once("luid_0x")?;
    let (high, s) = s.split_once("_0x")?;
    let (low, rest) = s.split_once("_phys_")?;
    let high = u32::from_str_radix(high, 16).ok()?;
    let low = u32::from_str_radix(low, 16).ok()?;
    Some(((high as u64) << 32 | low as u64, rest))
}

impl Adapters {
    pub fn engine(&mut self, name: &str, n: f64) {
        let Some((id, tail)) = instance(name) else {
            return;
        };
        let Some((physical, rest)) = tail.split_once("_eng_") else {
            return;
        };
        let Some((engine, _)) = rest.split_once("_engtype_") else {
            return;
        };
        if let (Ok(p), Ok(e)) = (physical.parse(), engine.parse())
            && n.is_finite()
            && n >= 0.0
        {
            *self
                .0
                .entry(id)
                .or_default()
                .engines
                .entry((p, e))
                .or_default() += n;
        }
    }
    pub fn memory(&mut self, name: &str, n: f64) {
        if let Some((id, _)) = instance(name)
            && n.is_finite()
            && n >= 0.0
        {
            *self.0.entry(id).or_default().used.get_or_insert(0.0) += n;
        }
    }
    pub fn report(&self, out: &mut Metrics) {
        let Some(g) = self.0.values().max_by_key(|g| {
            (
                g.capacity,
                if g.capacity == 0 {
                    g.used.unwrap_or_default() as u64
                } else {
                    0
                },
            )
        }) else {
            return;
        };
        if let Some(busy) = g.engines.values().copied().reduce(f64::max) {
            out.insert("gpu_busy_percent", busy.min(100.0));
        }
        if let Some(n) = g.used {
            out.insert("gpu_memory_used_bytes", n);
        }
        if g.capacity > 0 {
            out.insert("gpu_memory_total_bytes", g.capacity as f64);
        }
        if (1..1500).contains(&g.temperature) {
            out.insert("gpu_temperature_celsius", g.temperature as f64 / 10.0);
        }
        if (1..30000).contains(&g.rpm) {
            out.insert("gpu_fan_rpm", g.rpm as f64);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cpu_includes_idle_in_kernel() {
        let start = Times {
            idle: 10,
            kernel: 15,
            user: 10,
        };
        let end = Times {
            idle: 30,
            kernel: 45,
            user: 20,
        };
        assert_eq!(end.busy(start), Some(50.0));
        assert_eq!(end.busy(end), None);
        assert_eq!(start.busy(end), None);
    }
    #[test]
    fn traffic_requires_continuous_counters() {
        let a = Link {
            index: 4,
            received: 100,
            sent: 100,
        };
        let mut b = Link {
            index: 4,
            received: 300,
            sent: 200,
        };
        assert_eq!(b.rates(&a, 2.), Some((800., 400.)));
        assert_eq!(a.rates(&b, 2.), None);
        assert_eq!(b.rates(&a, 10.), None);
        b.index = 5;
        assert_eq!(b.rates(&a, 2.), None);
    }
    #[test]
    fn discrete_card_keeps_its_own_engines_and_sensors() {
        let mut cards = Adapters::default();
        cards.memory("luid_0x0_0x1_phys_0", 500.);
        cards.memory("luid_0x0_0x2_phys_0", 200.);
        cards.0.get_mut(&1).unwrap().capacity = 1024;
        let discrete = cards.0.get_mut(&2).unwrap();
        discrete.capacity = 8192;
        discrete.temperature = 543;
        for (pid, id, engine, n) in [
            (1, 1, 0, 99.),
            (2, 2, 0, 30.),
            (3, 2, 0, 45.),
            (4, 2, 1, 65.),
        ] {
            cards.engine(
                &format!("pid_{pid}_luid_0x0_0x{id}_phys_0_eng_{engine}_engtype_3d"),
                n,
            );
        }
        let mut out = Metrics::new();
        cards.report(&mut out);
        assert_eq!(out["gpu_busy_percent"], 75.);
        assert_eq!(out["gpu_memory_used_bytes"], 200.);
        assert_eq!(out["gpu_temperature_celsius"], 54.3);
        assert!(!out.contains_key("gpu_fan_rpm"));
    }
    #[test]
    fn single_gpu_without_sensors() {
        let mut cards = Adapters::default();
        let mut out = Metrics::new();
        cards.memory("luid_0x00000000_0x00000abc_phys_0", 1024.);
        cards.engine("pid_5_luid_0x0_0xabc_phys_0_eng_1_engtype_copy", f64::NAN);
        cards.engine("broken", 20.);
        cards.report(&mut out);
        assert_eq!(out, Metrics::from([("gpu_memory_used_bytes", 1024.)]));
    }
}
