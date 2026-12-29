use super::protocol::{Dialog, State, Transport, pair};
use crate::Metrics;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    io::{BufRead, BufReader, Result, Write},
    process::{ChildStdin, ChildStdout, Command, Stdio},
};

struct Fixture {
    pipes: RefCell<(ChildStdin, BufReader<ChildStdout>)>,
    expected: RefCell<String>,
}
impl Fixture {
    fn request(&self, path: &str, data: &[u8]) -> Result<Vec<u8>> {
        let mut pipes = self.pipes.borrow_mut();
        write!(pipes.0, "{path} ")?;
        pipes.0.write_all(data)?;
        pipes.0.write_all(b"\n")?;
        pipes.0.flush()?;
        let mut response = Vec::new();
        pipes.1.read_until(b'\n', &mut response)?;
        Ok(response)
    }
    fn group(&self, name: &str, data: Value) -> Value {
        let response = self
            .request(
                &format!("/internal/{name}"),
                &serde_json::to_vec(&data).unwrap(),
            )
            .unwrap();
        serde_json::from_slice(&response).unwrap()
    }
}
impl Transport for Fixture {
    fn post(&self, route: &str, body: &[u8]) -> Result<Vec<u8>> {
        self.request(&format!("/v1/{route}"), body)
    }
}
impl Dialog for Fixture {
    fn show_code(&self, code: &str) -> bool {
        let claim = self.group("claim", json!({"code":code}));
        *self.expected.borrow_mut() = claim["challenge"].as_str().unwrap().to_string();
        true
    }
    fn confirm(&self, challenge: &str) -> bool {
        assert_eq!(challenge, self.expected.borrow().as_str());
        true
    }
}
#[test]
fn rust_to_python_with_disposable_http_listeners() {
    let mut child = Command::new("python3")
        .args(["-B", "server/contract_fixture.py"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let client = Fixture {
        pipes: RefCell::new((
            child.stdin.take().unwrap(),
            BufReader::new(child.stdout.take().unwrap()),
        )),
        expected: RefCell::default(),
    };
    assert_eq!(client.status().unwrap(), State::Unbound);
    assert!(pair(&client, &client).unwrap());
    let metrics = Metrics::from([
        ("cpu_busy_percent", 42.),
        ("game_id", 1.),
        ("present_fps", 135.),
    ]);
    client.push(&metrics).unwrap();
    let sample = client.group("query", json!({}));
    assert_eq!(sample["metrics"], json!(metrics));
    assert_eq!(sample["gameTitle"], "PUBG · 绝地求生");
    assert_eq!(client.group("revoke", json!({}))["state"], "unbound");
    assert_eq!(client.status().unwrap(), State::Unbound);
    drop(client);
    assert!(child.wait().unwrap().success());
}
