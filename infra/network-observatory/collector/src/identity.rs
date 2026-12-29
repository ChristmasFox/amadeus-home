use std::{
    fs,
    io::{Error, Result, Write},
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};

pub fn directory() -> Result<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA").ok_or_else(|| Error::other("no profile"))?;
    let dir = PathBuf::from(base).join("AmadeusCollector").join("state");
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn dpapi(input: &mut [u8], encrypt: bool) -> Result<Vec<u8>> {
    let data = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &data,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &data,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(Error::last_os_error());
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(bytes)
    }
}
pub fn load(path: &Path) -> Result<[u8; 32]> {
    if !(1..=4096).contains(&fs::metadata(path)?.len()) {
        return Err(Error::other("invalid identity size"));
    }
    dpapi(&mut fs::read(path)?, false)?
        .try_into()
        .map_err(|_| Error::other("invalid identity"))
}
pub fn create(path: &Path) -> Result<[u8; 32]> {
    let mut key = [0u8; 32];
    if unsafe {
        BCryptGenRandom(
            null_mut(),
            key.as_mut_ptr(),
            32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    } != 0
    {
        return Err(Error::other("random generator unavailable"));
    }
    let encrypted = dpapi(&mut key, true)?;
    let staging = path.with_extension("tmp");
    let mut file = fs::File::create(&staging)?;
    file.write_all(&encrypted)?;
    file.sync_all()?;
    drop(file);
    fs::rename(staging, path)?;
    load(path)
}
