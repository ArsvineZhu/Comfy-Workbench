use serde::Serialize;

use crate::error::CliError;

pub fn print_value<T: Serialize>(
    value: &T,
    as_json: bool,
    human: impl FnOnce(&T) -> String,
) -> Result<(), CliError> {
    if as_json {
        println!("{}", serde_json::to_string_pretty(value)?);
    } else {
        println!("{}", human(value));
    }
    Ok(())
}

pub fn print_json_pretty(value: &serde_json::Value) -> Result<(), CliError> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}
