//! Generates the helper protocol from `proto/` with protox, a protobuf compiler in Rust, so the
//! build needs no `protoc` binary.

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let proto_root = "../../proto";
    println!("cargo:rerun-if-changed={proto_root}");
    // A release build carries the app's version (scripts/build-helpers.ts); a change rebuilds.
    println!("cargo:rerun-if-env-changed=LAZURIO_APP_VERSION");
    let descriptors = protox::compile(
        [
            "lazurio/app/device/v1/device.proto",
            "lazurio/app/helper/v1/helper.proto",
            "lazurio/app/tailnet/v1/tailnet.proto",
        ],
        [proto_root],
    )?;
    prost_build::Config::new().compile_fds(descriptors)?;
    windows_resource()?;
    Ok(())
}

/// The name a person reads for this executable on Windows, for example when Windows asks about it:
/// a file description, the product and the app's version, and the app's icon when
/// `pnpm build:helpers` gives it (`LAZURIO_APP_ICON`, made from apps/desktop/build/icon.png).
fn windows_resource() -> std::io::Result<()> {
    println!("cargo:rerun-if-env-changed=LAZURIO_APP_ICON");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return Ok(());
    }
    let version = std::env::var("LAZURIO_APP_VERSION").unwrap_or_else(|_| "0.0.0".to_owned());
    let numbers: Vec<u64> = version
        .split(['.', '-'])
        .take(3)
        .map(|part| part.parse().unwrap_or(0))
        .collect();
    let packed = numbers
        .iter()
        .chain(std::iter::repeat(&0))
        .take(4)
        .fold(0_u64, |packed, number| (packed << 16) | (number & 0xffff));
    let mut resource = winresource::WindowsResource::new();
    resource
        .set("FileDescription", "Lazurio App – pomocník zařízení")
        .set("ProductName", "Lazurio App")
        .set("CompanyName", "Lazurio")
        .set("LegalCopyright", "Copyright © 2026 Lazurio")
        .set("OriginalFilename", "lazurio-device.exe")
        .set("InternalName", "lazurio-device")
        .set("FileVersion", &version)
        .set("ProductVersion", &version)
        .set_version_info(winresource::VersionInfo::FILEVERSION, packed)
        .set_version_info(winresource::VersionInfo::PRODUCTVERSION, packed);
    if let Ok(icon) = std::env::var("LAZURIO_APP_ICON") {
        // A changed icon file rebuilds too, not only a changed path.
        println!("cargo:rerun-if-changed={icon}");
        resource.set_icon(&icon);
    }
    resource.compile()
}
