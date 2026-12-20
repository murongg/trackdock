fn main() {
    // Ensure release builds re-embed static SPA assets whenever `web/dist` is rebuilt.
    println!("cargo:rerun-if-changed=../../web/dist");
}
