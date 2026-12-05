fn main() {
    println!("cargo:rerun-if-changed=assets/icon.ico");
    #[cfg(target_os = "windows")]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("assets/icon.ico");
        res.set("ProductName", "WhatsApp HL");
        res.set("FileDescription", "WhatsApp HL Desktop Client");
        res.set("CompanyName", "Achmad128");
        res.set("OriginalFilename", "WhatsApp-HL.exe");
        res.set("InternalName", "WhatsApp-HL");
        res.set("LegalCopyright", "Copyright (c) 2026 Achmad128");
        res.compile().expect("Failed to compile Windows resources");
    }
}
