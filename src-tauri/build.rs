fn main() {
    // tauri-build 默认不监听 icons/，换图标后 exe 里会残留旧资源
    println!("cargo:rerun-if-changed=icons");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    tauri_build::build();
}
