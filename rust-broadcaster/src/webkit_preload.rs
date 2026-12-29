use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_int, c_void};
use std::ptr;

#[link(name = "dl")]
extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

const RTLD_NEXT: *mut c_void = -1isize as *mut c_void;

type Execve = unsafe extern "C" fn(*const c_char, *const *const c_char, *const *const c_char) -> c_int;
type PosixSpawn = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    *const c_void,
    *const c_void,
    *const *const c_char,
    *const *const c_char,
) -> c_int;

fn real_execve() -> Option<Execve> {
    let symbol = unsafe { dlsym(RTLD_NEXT, b"execve\0".as_ptr() as *const c_char) };
    if symbol.is_null() {
        None
    } else {
        Some(unsafe { std::mem::transmute(symbol) })
    }
}

fn real_posix_spawn() -> Option<PosixSpawn> {
    let symbol = unsafe { dlsym(RTLD_NEXT, b"posix_spawn\0".as_ptr() as *const c_char) };
    if symbol.is_null() {
        None
    } else {
        Some(unsafe { std::mem::transmute(symbol) })
    }
}

fn real_posix_spawnp() -> Option<PosixSpawn> {
    let symbol = unsafe { dlsym(RTLD_NEXT, b"posix_spawnp\0".as_ptr() as *const c_char) };
    if symbol.is_null() {
        None
    } else {
        Some(unsafe { std::mem::transmute(symbol) })
    }
}

fn is_webkit_web_process(path: *const c_char) -> bool {
    if path.is_null() {
        return false;
    }
    let Ok(text) = (unsafe { CStr::from_ptr(path) }).to_str() else {
        return false;
    };
    text.ends_with("WebKitWebProcess")
}

fn stamp_browser_identity() {
    let Ok(cmd) = std::fs::read("/proc/self/cmdline") else {
        return;
    };
    if !String::from_utf8_lossy(&cmd).contains("WebKitWebProcess") {
        return;
    }
    let Some(name) = browser_stream_name() else {
        return;
    };
    std::env::set_var("PULSE_PROP_OVERRIDE_application.name", &name);
    std::env::set_var("PULSE_PROP_OVERRIDE_media.name", &name);
    std::env::set_var(
        "PULSE_PROP_OVERRIDE",
        format!("application.name={name} media.name={name}"),
    );
}

#[used]
#[link_section = ".init_array"]
static INIT: unsafe extern "C" fn() = {
    unsafe extern "C" fn init() {
        stamp_browser_identity();
    }
    init
};

fn browser_stream_name() -> Option<String> {
    let name = std::env::var("OBST_BROWSER_STREAM").ok()?;
    if name.starts_with("obst-browser") {
        Some(name)
    } else {
        None
    }
}

fn rewritten_env(envp: *const *const c_char, name: &str) -> Option<Vec<*const c_char>> {
    let mut owned = Vec::new();
    if !envp.is_null() {
        let mut index = 0;
        loop {
            let entry = unsafe { *envp.add(index) };
            if entry.is_null() {
                break;
            }
            let text = unsafe { CStr::from_ptr(entry) }.to_string_lossy();
            if !text.starts_with("PULSE_PROP_OVERRIDE")
                && !text.starts_with("PULSE_PROP_application.name=")
                && !text.starts_with("PULSE_PROP_media.name=")
                && !text.starts_with("PULSE_PROP=")
            {
                owned.push(CString::new(text.as_bytes()).ok()?);
            }
            index += 1;
        }
    }
    owned.push(CString::new(format!("PULSE_PROP_OVERRIDE_application.name={name}")).ok()?);
    owned.push(CString::new(format!("PULSE_PROP_OVERRIDE_media.name={name}")).ok()?);
    owned.push(CString::new(format!(
        "PULSE_PROP_OVERRIDE=application.name={name} media.name={name}"
    ))
    .ok()?);
    let mut ptrs: Vec<*const c_char> = owned.iter().map(|item| item.as_ptr()).collect();
    ptrs.push(ptr::null());
    std::mem::forget(owned);
    Some(ptrs)
}

#[no_mangle]
pub unsafe extern "C" fn execve(
    path: *const c_char,
    argv: *const *const c_char,
    envp: *const *const c_char,
) -> c_int {
    let Some(real) = real_execve() else {
        return -1;
    };
    if is_webkit_web_process(path) {
        if let Some(name) = browser_stream_name() {
            if let Some(rewritten) = rewritten_env(envp, &name) {
                let result = real(path, argv, rewritten.as_ptr());
                std::mem::forget(rewritten);
                return result;
            }
        }
    }
    real(path, argv, envp)
}

unsafe fn spawn_with(
    real: Option<PosixSpawn>,
    pid: *mut c_void,
    path: *const c_char,
    actions: *const c_void,
    attr: *const c_void,
    argv: *const *const c_char,
    envp: *const *const c_char,
) -> c_int {
    let Some(real) = real else {
        return -1;
    };
    if is_webkit_web_process(path) {
        if let Some(name) = browser_stream_name() {
            if let Some(rewritten) = rewritten_env(envp, &name) {
                let result = real(pid, path, actions, attr, argv, rewritten.as_ptr());
                std::mem::forget(rewritten);
                return result;
            }
        }
    }
    real(pid, path, actions, attr, argv, envp)
}

#[no_mangle]
pub unsafe extern "C" fn posix_spawn(
    pid: *mut c_void,
    path: *const c_char,
    actions: *const c_void,
    attr: *const c_void,
    argv: *const *const c_char,
    envp: *const *const c_char,
) -> c_int {
    spawn_with(real_posix_spawn(), pid, path, actions, attr, argv, envp)
}

#[no_mangle]
pub unsafe extern "C" fn posix_spawnp(
    pid: *mut c_void,
    path: *const c_char,
    actions: *const c_void,
    attr: *const c_void,
    argv: *const *const c_char,
    envp: *const *const c_char,
) -> c_int {
    spawn_with(real_posix_spawnp(), pid, path, actions, attr, argv, envp)
}
