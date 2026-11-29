import hashlib
import json
import struct
from pathlib import Path

MANIFEST = json.loads(Path(__file__).with_name("manifest.json").read_text(encoding="utf-8"))


class AssetError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def data_hashes(directory):
    return {entry["path"]: sha256(directory / entry["path"]) for entry in MANIFEST["bucket"]["files"]}


def validate_dataset(directory, *, verify_hashes=True):
    import pyarrow.parquet as parquet

    files = MANIFEST["bucket"]["files"]
    for entry in files:
        path = directory / entry["path"]
        if not path.is_file():
            raise AssetError("DATASET_INCOMPLETE", f"缺少词库文件：{path.name}")
    cache = directory / "tags_embedding"
    try:
        version = json.loads((cache / "version_data.json").read_text(encoding="utf-8"))
        expected_version = MANIFEST["bucket"]["versionData"]
        if any(version.get(key) != value for key, value in expected_version.items()):
            raise ValueError("版本与锁定清单不符")
        for entry in files:
            if (directory / entry["path"]).stat().st_size != entry["size"]:
                raise ValueError(f"{entry['path']} 文件大小不符")
        with (cache / "danbooru_multiview_embeddings.safetensors").open("rb") as file:
            header_size = struct.unpack("<Q", file.read(8))[0]
            if header_size > 65536:
                raise ValueError("向量文件头异常")
            tensors = json.loads(file.read(header_size))
        row_count = parquet.ParquetFile(cache / "tags_metadata.parquet").metadata.num_rows
        expected = MANIFEST["bucket"]["tensorHeader"]
        if any(tensors.get(name) != value or row_count != value["shape"][0] for name, value in expected.items()):
            raise ValueError("向量维度或元数据行数不符")
        if verify_hashes:
            hashes = json.loads((directory / ".prompt-ide-data.json").read_text(encoding="utf-8"))
            if hashes != data_hashes(directory):
                raise ValueError("词库内容已变更，请重新下载")
    except (OSError, ValueError, KeyError, TypeError, struct.error) as error:
        raise AssetError("DATASET_MISMATCH", f"词库与锁定清单不符：{error}") from error


def model_file_matches(path, entry, *, verify_hash=True):
    if not path.is_file() or path.stat().st_size != entry["size"]:
        return False
    if not verify_hash:
        return True
    if "sha256" in entry:
        return sha256(path) == entry["sha256"]
    sha = hashlib.sha1(usedforsecurity=False)
    sha.update(f"blob {entry['size']}\0".encode("ascii"))
    sha.update(path.read_bytes())
    return sha.hexdigest() == entry["gitBlob"]


def validate_model(directory, *, verify_hashes=False):
    for entry in MANIFEST["model"]["files"]:
        path = directory / entry["path"]
        if not model_file_matches(path, entry, verify_hash=verify_hashes):
            raise AssetError("MODEL_UNAVAILABLE", f"模型文件缺失或不完整：{path.name}")
