use crate::Metrics;
use serde_json::{Value, json};
use std::io::{Error, Result};

#[derive(Debug, PartialEq)]
pub enum State {
    Unbound,
    Pending(String),
    Claimed(String),
    Bound,
}
fn decode(response: &[u8]) -> Result<State> {
    let data: Value = serde_json::from_slice(response)?;
    let code = data["code"].as_str().unwrap_or_default();
    let challenge = data["challenge"].as_str().unwrap_or_default();
    match data["state"].as_str() {
        Some("unbound") => Ok(State::Unbound),
        Some("bound") => Ok(State::Bound),
        Some("pending")
            if code.len() == 9
                && code.bytes().enumerate().all(|(i, c)| {
                    if i == 4 {
                        c == b'-'
                    } else {
                        c.is_ascii_uppercase() || c.is_ascii_digit()
                    }
                }) =>
        {
            Ok(State::Pending(code.into()))
        }
        Some("claimed")
            if challenge.len() == 6 && challenge.bytes().all(|c| c.is_ascii_digit()) =>
        {
            Ok(State::Claimed(challenge.into()))
        }
        _ => Err(Error::other("invalid response")),
    }
}
pub trait Transport {
    fn post(&self, route: &str, body: &[u8]) -> Result<Vec<u8>>;
    fn call(&self, route: &str, data: Value) -> Result<State> {
        decode(&self.post(route, &serde_json::to_vec(&data)?)?)
    }
    fn status(&self) -> Result<State> {
        self.call("status", json!({}))
    }
    fn reset(&self) -> Result<()> {
        if self.call("reset", json!({}))? != State::Unbound {
            return Err(Error::other("reset rejected"));
        }
        Ok(())
    }
    fn push(&self, metrics: &Metrics) -> Result<()> {
        if self.call("push", json!({"metrics":metrics}))? != State::Bound {
            return Err(Error::other("unbound"));
        }
        Ok(())
    }
}

pub trait Dialog {
    fn show_code(&self, code: &str) -> bool;
    fn confirm(&self, challenge: &str) -> bool;
}

pub fn pair(api: &impl Transport, ui: &impl Dialog) -> Result<bool> {
    let mut state = api.call("pair", json!({}))?;
    loop {
        state = match state {
            State::Bound => return Ok(true),
            State::Unbound => return Ok(false),
            State::Pending(code) => {
                if !ui.show_code(&code) {
                    return Ok(false);
                }
                api.status()?
            }
            State::Claimed(challenge) => {
                let accept = ui.confirm(&challenge);
                let next = api.call("confirm", json!({"challenge":challenge,"accept":accept}))?;
                return Ok(accept && next == State::Bound);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    struct Fake(RefCell<Vec<(&'static str, Value, Value)>>, bool);
    impl Transport for Fake {
        fn post(&self, route: &str, body: &[u8]) -> Result<Vec<u8>> {
            let (expected, request, response) = self.0.borrow_mut().remove(0);
            assert_eq!(expected, route);
            assert_eq!(serde_json::from_slice::<Value>(body)?, request);
            Ok(serde_json::to_vec(&response)?)
        }
    }
    impl Dialog for Fake {
        fn show_code(&self, code: &str) -> bool {
            assert_eq!(code, "ABCD-1234");
            true
        }
        fn confirm(&self, challenge: &str) -> bool {
            assert_eq!(challenge, "001234");
            self.1
        }
    }
    #[test]
    fn confirmation_before_upload() {
        for accept in [true, false] {
            let pending = json!({"state":"pending","code":"ABCD-1234"});
            let bound = json!({"state":"bound"});
            let mut flow = vec![
                ("pair", json!({}), pending.clone()),
                (
                    "status",
                    json!({}),
                    json!({"state":"claimed","challenge":"001234"}),
                ),
                (
                    "confirm",
                    json!({"challenge":"001234","accept":accept}),
                    if accept { bound.clone() } else { pending },
                ),
            ];
            if accept {
                flow.push(("push", json!({"metrics":{"cpu_busy_percent":20.0}}), bound));
            }
            flow.push(("reset", json!({}), json!({"state":"unbound"})));
            let fake = Fake(flow.into(), accept);
            let result = pair(&fake, &fake).unwrap();
            assert_eq!(result, accept);
            if result {
                fake.push(&Metrics::from([("cpu_busy_percent", 20.)]))
                    .unwrap();
            }
            fake.reset().unwrap();
            assert!(fake.0.borrow().is_empty())
        }
    }
    #[test]
    fn no_free_text_in_dialog() {
        for data in [
            json!({"state":"claimed","challenge":"12345\n"}),
            json!({"state":"pending","code":"ABCD-12 4"}),
            json!({"state":"launch"}),
        ] {
            assert!(decode(&serde_json::to_vec(&data).unwrap()).is_err())
        }
    }
}
