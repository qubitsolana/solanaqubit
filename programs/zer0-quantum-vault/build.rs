use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=ZER0_QUANTUM_BUILD_PROGRAM_ID");
    let id = env::var("ZER0_QUANTUM_BUILD_PROGRAM_ID")
        .unwrap_or_else(|_| "8fzJXZMn48p1G2ne5c9YRgxaCcoTa4ZPmPCVpByReC4o".into());
    assert!(
        (32..=44).contains(&id.len())
            && id.bytes().all(
                |b| b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".contains(&b)
            ),
        "Invalid build program address"
    );
    fs::write(
        PathBuf::from(env::var("OUT_DIR").unwrap()).join("program_id.rs"),
        format!("declare_id!(\"{}\");", id),
    )
    .unwrap();
}
