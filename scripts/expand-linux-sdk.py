import sys
import tarfile
from pathlib import Path, PurePosixPath


def extract(archive: str, destination: Path, platform: str) -> None:
    if destination.is_symlink() or (destination.exists() and any(destination.iterdir())):
        raise ValueError("Linux SDK destination must be empty")
    seen = set()
    links = set()
    with tarfile.open(archive, mode="r:gz") as source:
        for member in source:
            path = PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts or "\\" in member.name or ":" in member.name or path in seen:
                raise ValueError(f"Unsafe or duplicate SDK path: {member.name}")
            seen.add(path)
            if member.issym():
                target = member.linkname
                if not target or target in (".", "..") or any(c in target for c in "/\\:"):
                    raise ValueError(f"Expected a sibling SDK link: {member.name}")
                links.add(path)
            elif not (member.isfile() or member.isdir()):
                raise ValueError(f"Unsupported SDK entry: {member.name}")
        if any(parent in links for path in seen for parent in path.parents):
            raise ValueError("SDK links must not be directories")
        source.extractall(destination, filter="data")
    for link in links:
        if not (destination / link).is_file():
            raise ValueError(f"Broken SDK link: {link}")
    with (destination / "bin/liblyflow_core.so").open("rb") as library:
        header = library.read(20)
    machine = {"linux-x64": 62, "linux-arm64": 183}[platform]
    if header[:6] != b"\x7fELF\x02\x01" or header[16:20] != bytes((3, 0, machine, 0)):
        raise ValueError(f"Expected a {platform} ELF shared library")


if __name__ == "__main__":
    extract(sys.argv[1], Path(sys.argv[2]), sys.argv[3])
