//! The engine's clipboard helper on a Mac, copied where the engine accepts it.
//! The engine starts `agent-desktop-macos-helper` only from a path whose every directory belongs to
//! root or to the person and no one else may write; `/Applications` belongs to the group `admin`,
//! so the helper packaged in the app is refused there. The Device helper copies it into a private
//! folder of the app's data and gives the engine that path (`AGENT_DESKTOP_MACOS_HELPER_PATH`).
//!
//! The copy is written anew at each start of the Device helper, from the bytes of the packaged
//! helper (no extended attributes, so no quarantine), under a temporary name with mode 0755, compared
//! with what was read, and renamed into place: no older version and no half-written file is used
//! after an update or a crash. Nothing here weakens the engine's own checks, which run on the copy.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// The name the engine requires for its helper.
pub const HELPER_NAME: &str = "agent-desktop-macos-helper";

/// The variable through which the engine takes the helper's absolute path.
pub const HELPER_PATH_VARIABLE: &str = "AGENT_DESKTOP_MACOS_HELPER_PATH";

/// The private folder under the data directory.
const FOLDER: &str = "engine-helpers";

/// The start of a temporary copy's name; one left by a crash is removed at the next start.
const TEMPORARY: &str = ".agent-desktop-macos-helper.";

/// Copies `source` into `<data_directory>/engine-helpers/agent-desktop-macos-helper` and returns that
/// path.
///
/// # Errors
///
/// Fails when the folder is not a directory of this user only (it is created with mode 0700 and
/// made so), when the source cannot be read, or when the copy cannot be written, read back equal or
/// renamed into place. Then the engine gets no path and refuses the clipboard as before.
pub fn private_copy(source: &Path, data_directory: &Path) -> io::Result<PathBuf> {
    let folder = data_directory.join(FOLDER);
    private_folder(&folder)?;
    for entry in fs::read_dir(&folder)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with(TEMPORARY) {
            fs::remove_file(entry.path())?;
        }
    }
    let bytes = fs::read(source)?;
    let temporary = folder.join(format!(
        "{TEMPORARY}{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_nanos())
    ));
    let written = write_new(&temporary, &bytes).and_then(|()| {
        if fs::read(&temporary)? == bytes {
            Ok(())
        } else {
            Err(io::Error::other(
                "the copy differs from the packaged helper",
            ))
        }
    });
    if let Err(error) = written {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    let target = folder.join(HELPER_NAME);
    if let Err(error) = fs::rename(&temporary, &target) {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    // The rename is durable before the engine looks; a failure here leaves a whole file anyway.
    let _ = File::open(&folder).and_then(|folder| folder.sync_all());
    Ok(target)
}

/// Makes `folder` a directory of this user with mode 0700, never through a symbolic link.
fn private_folder(folder: &Path) -> io::Result<()> {
    match DirBuilder::new().mode(0o700).create(folder) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let metadata = fs::symlink_metadata(folder)?;
    if !metadata.file_type().is_dir() || metadata.uid() != nix::unistd::geteuid().as_raw() {
        return Err(io::Error::other(
            "the helper's folder is not a directory of this user",
        ));
    }
    fs::set_permissions(folder, fs::Permissions::from_mode(0o700))
}

/// Writes `bytes` to a new file at `path` with mode 0755, never through a symbolic link.
fn write_new(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .custom_flags(nix::libc::O_NOFOLLOW)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    // Set after writing, whatever the umask: executable, written only by its owner.
    file.set_permissions(fs::Permissions::from_mode(0o755))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::testkit::scratch;

    fn packaged(directory: &Path, bytes: &[u8]) -> PathBuf {
        fs::create_dir_all(directory).expect("the app's folder");
        let source = directory.join(HELPER_NAME);
        fs::write(&source, bytes).expect("the packaged helper");
        source
    }

    fn mode(path: &Path) -> u32 {
        fs::symlink_metadata(path).expect("metadata").mode() & 0o7777
    }

    #[test]
    fn copies_the_packaged_helper_into_a_folder_of_this_user_only() {
        let root = scratch("helper-copy");
        let source = packaged(&root.join("app"), b"helper v1");
        let data = root.join("data");
        fs::create_dir_all(&data).expect("the data directory");
        let copy = private_copy(&source, &data).expect("a copy");
        assert_eq!(copy, data.join(FOLDER).join(HELPER_NAME));
        assert_eq!(fs::read(&copy).expect("the copy"), b"helper v1");
        assert_eq!(mode(&copy), 0o755);
        assert_eq!(mode(&data.join(FOLDER)), 0o700);
        let metadata = fs::symlink_metadata(&copy).expect("metadata");
        assert!(metadata.file_type().is_file());
        assert_eq!(metadata.nlink(), 1);
    }

    #[test]
    fn writes_the_copy_anew_at_each_start_so_an_update_never_runs_an_older_one() {
        let root = scratch("helper-update");
        let data = root.join("data");
        fs::create_dir_all(&data).expect("the data directory");
        let first = packaged(&root.join("old"), b"helper v1");
        private_copy(&first, &data).expect("the first copy");
        let second = packaged(&root.join("new"), b"helper v2, longer");
        let copy = private_copy(&second, &data).expect("the second copy");
        assert_eq!(fs::read(&copy).expect("the copy"), b"helper v2, longer");
    }

    #[test]
    fn removes_what_a_crash_left_and_makes_a_loose_folder_private_again() {
        let root = scratch("helper-crash");
        let data = root.join("data");
        let folder = data.join(FOLDER);
        fs::create_dir_all(&folder).expect("the folder");
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o777)).expect("loose");
        let left = folder.join(format!("{TEMPORARY}1.2"));
        fs::write(&left, b"half").expect("a half-written copy");
        let source = packaged(&root.join("app"), b"helper");
        private_copy(&source, &data).expect("a copy");
        assert!(!left.exists(), "the half-written copy is gone");
        assert_eq!(mode(&folder), 0o700);
    }

    #[test]
    fn never_writes_through_a_symbolic_link() {
        let root = scratch("helper-symlink");
        let data = root.join("data");
        fs::create_dir_all(&data).expect("the data directory");
        let elsewhere = root.join("elsewhere");
        fs::create_dir_all(&elsewhere).expect("another folder");
        std::os::unix::fs::symlink(&elsewhere, data.join(FOLDER)).expect("a link for the folder");
        let source = packaged(&root.join("app"), b"helper");
        assert!(private_copy(&source, &data).is_err());
        assert!(
            fs::read_dir(&elsewhere)
                .expect("the other folder")
                .next()
                .is_none(),
            "nothing written through the link"
        );
    }

    #[test]
    fn a_missing_packaged_helper_gives_no_path() {
        let root = scratch("helper-missing");
        let data = root.join("data");
        fs::create_dir_all(&data).expect("the data directory");
        assert!(private_copy(&root.join("app").join(HELPER_NAME), &data).is_err());
        assert!(!data.join(FOLDER).join(HELPER_NAME).exists());
    }
}
