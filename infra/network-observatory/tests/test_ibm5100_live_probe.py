import json
import unittest

from ibm5100_live_probe import BUILD, by_scrape, evaluate


class LiveProbeTests(unittest.TestCase):
    def setUp(self):
        self.base = dict(reachable=1, collector_build=BUILD, collector_uptime_seconds=120, cpu_busy_percent=17,
                         gpu_busy_percent=75, gpu_temperature_celsius=50, gpu_memory_used_bytes=500,
                         collector_cpu_percent=0, collector_working_set_bytes=100, memory_used_bytes=200,
                         network_receive_bps=0, network_send_bps=0, probe_success_gateway=1,
                         probe_success_internet=1, probe_samples_gateway=30, probe_samples_internet=30,
                         desktop_connected=1, desktop_working_set_bytes=100, adlx_state=1,
                         adlx_gpu_hotspot_celsius=68, adlx_gpu_fan_rpm=0, thermal_state=2,
                         thermal_cpu_temperature_celsius=55, present_state=0)
        self.playing = dict(self.base, present_state=2, game_id=1, present_fps=174, present_frame_time_ms=5.75,
                            present_low_fps=102, present_frame_p99_ms=8, present_cpu_percent=0,
                            present_working_set_bytes=250)
        self.paused = dict(self.base, paused_fps=171, paused_game_id=1, paused_age_seconds=1, paused_source=1)
        self.samples = {100000: self.playing, 102000: self.playing, 104000: self.playing, 106000: self.paused}

    def test_native_then_idle(self):
        result, info = evaluate(self.samples, 108000)
        self.assertTrue(all(result.values()))
        self.assertEqual(info["present_samples"], 3)
        self.assertEqual(info["last_present_fps"], 174)

    def test_stale_or_incomplete_never_passes(self):
        self.assertFalse(any(evaluate(self.samples, 121000)[0].values()))
        self.samples[106000] = dict(self.base, collector_uptime_seconds=0)
        self.assertFalse(evaluate(self.samples, 108000)[0]["frames"])
        self.samples[106000] = dict(self.base, collector_build=200)
        self.assertFalse(evaluate(self.samples, 108000)[0]["build"])
        self.samples[106000] = dict(self.base, thermal_state=1)
        self.assertFalse(evaluate(self.samples, 108000)[0]["temperature"])
        self.samples[106000] = dict(self.base, present_fps=156)
        self.assertFalse(evaluate(self.samples, 108000)[0]["returned_to_desktop"])

    def test_no_amd_or_missing_process_fallback(self):
        self.samples[102000] = dict(self.playing, present_fps=0, amd_fps=144, adlx_fps=155)
        self.assertFalse(evaluate(self.samples, 108000)[0]["frames"])
        self.samples[102000] = dict(self.playing, desktop_connected=0)
        self.assertFalse(evaluate(self.samples, 108000)[0]["frames"])

    def test_paused_is_a_separate_consistent_sample(self):
        for patch in (dict(paused_fps=0), dict(paused_age_seconds=200), dict(game_id=1),
                      dict(paused_game_id=2), dict(paused_source=2), dict(adlx_fps=50)):
            self.samples[106000] = dict(self.paused, **patch)
            self.assertFalse(evaluate(self.samples, 108000)[0]["paused"], patch)
        self.samples[106000] = self.paused
        self.samples[104000] = dict(self.playing, game_id=99999)
        self.assertFalse(evaluate(self.samples, 108000)[0]["game"])
        self.samples[104000] = dict(self.playing, game_id=0)
        self.samples[106000] = dict(self.paused, paused_game_id=0)
        self.assertTrue(all(evaluate(self.samples, 108000)[0].values()))

    def test_separate_probe_labels(self):
        labels = {"job": "ibm5100", "instance": "IBM-5100", "__name__": "ibm5100_probe_success"}
        data = "\n".join(json.dumps({"metric": dict(labels, target=k), "timestamps": [8000], "values": [v]})
                         for k, v in (("gateway", 0), ("internet", 1)))
        self.assertEqual(by_scrape(data), {8000: {"probe_success_gateway": 0, "probe_success_internet": 1}})
        with self.assertRaises(ValueError):
            by_scrape(data.replace("target", "process"))


if __name__ == "__main__":
    unittest.main()
