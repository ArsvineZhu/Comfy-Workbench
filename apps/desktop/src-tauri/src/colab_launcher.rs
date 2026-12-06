use std::env;
use std::io;
use std::process::{self, Command};

fn run() -> io::Result<i32> {
    let python = env::current_exe()?.with_file_name("python.exe");
    let status = Command::new(python)
        .args(["-m", "comfy_kit.cloud.colab_sdk_adapter"])
        .args(env::args_os().skip(1))
        .status()?;
    Ok(status.code().unwrap_or(1))
}

fn main() {
    match run() {
        Ok(code) => process::exit(code),
        Err(error) => {
            eprintln!("Unable to launch the bundled Colab CLI: {error}");
            process::exit(1);
        }
    }
}
