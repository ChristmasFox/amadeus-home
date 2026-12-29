use crate::protocol::Transport;
use std::{
    ffi::c_void,
    io::{Error, Result},
    ptr::{null, null_mut},
};
use windows_sys::{Win32::Networking::WinHttp::*, core::w};

struct Handle(*mut c_void);
impl Handle {
    fn new(raw: *mut c_void) -> Result<Self> {
        if raw.is_null() {
            Err(Error::last_os_error())
        } else {
            Ok(Self(raw))
        }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            WinHttpCloseHandle(self.0);
        }
    }
}
fn check(ok: i32) -> Result<()> {
    if ok == 0 {
        Err(Error::last_os_error())
    } else {
        Ok(())
    }
}

pub struct Client {
    conn: Handle,
    _session: Handle,
    headers: Vec<u16>,
}
impl Client {
    pub fn new(key: &[u8; 32]) -> Result<Self> {
        let host = option_env!("AMADEUS_COLLECTOR_HOST").unwrap_or_default();
        if host.is_empty()
            || host.ends_with(".invalid")
            || host.len() > 253
            || !host
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.'))
        {
            return Err(Error::other("missing host"));
        }
        let hostname: Vec<_> = host.encode_utf16().chain([0]).collect();
        let token: String = key.iter().map(|n| format!("{n:02x}")).collect();
        let headers =
            format!("Content-Type: application/json\r\nAuthorization: Bearer {token}\r\n")
                .encode_utf16()
                .collect();
        unsafe {
            let session = Handle::new(WinHttpOpen(
                w!("AmadeusCollector/0.1"),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                null(),
                null(),
                0,
            ))?;
            check(WinHttpSetTimeouts(session.0, 5000, 12000, 12000, 12000))?;
            let conn = Handle::new(WinHttpConnect(session.0, hostname.as_ptr(), 443, 0))?;
            Ok(Self {
                conn,
                _session: session,
                headers,
            })
        }
    }
}

impl Transport for Client {
    fn post(&self, route: &str, body: &[u8]) -> Result<Vec<u8>> {
        let path: Vec<_> = format!("/v1/{route}").encode_utf16().chain([0]).collect();
        unsafe {
            let request = Handle::new(WinHttpOpenRequest(
                self.conn.0,
                w!("POST"),
                path.as_ptr(),
                null(),
                null(),
                null(),
                WINHTTP_FLAG_SECURE,
            ))?;
            let h = request.0;
            let policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            check(WinHttpSetOption(
                h,
                WINHTTP_OPTION_REDIRECT_POLICY,
                (&raw const policy).cast(),
                4,
            ))?;
            check(WinHttpSendRequest(
                h,
                self.headers.as_ptr(),
                self.headers.len() as u32,
                body.as_ptr().cast(),
                body.len() as u32,
                body.len() as u32,
                0,
            ))?;
            check(WinHttpReceiveResponse(h, null_mut()))?;
            let mut status = 0u32;
            check(WinHttpQueryHeaders(
                h,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(),
                (&raw mut status).cast(),
                &mut 4,
                null_mut(),
            ))?;
            if status != 200 {
                return Err(Error::other(format!("HTTP {status}")));
            }
            let mut data = [0u8; 4096];
            let mut used = 0usize;
            while used < data.len() {
                let mut read = 0;
                check(WinHttpReadData(
                    h,
                    data[used..].as_mut_ptr().cast(),
                    (data.len() - used) as u32,
                    &mut read,
                ))?;
                if read == 0 {
                    return Ok(data[..used].to_vec());
                }
                used += read as usize;
            }
            Err(Error::other("response too large"))
        }
    }
}
