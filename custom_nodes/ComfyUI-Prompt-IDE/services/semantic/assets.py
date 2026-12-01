from __future__ import annotations

import hashlib
import json
import struct
from collections.abc import Mapping
from pathlib import Path
from typing import TypedDict


class BucketFileSpec(TypedDict):
    path: str
    size: int
    uploadedAt: str
    xetHash: str


class TensorHeaderSpec(TypedDict):
    dtype: str
    shape: list[int]


class BucketManifestSpec(TypedDict):
    id: str
    bytes: int
    versionData: dict[str, object]
    tensorHeader: dict[str, TensorHeaderSpec]
    files: list[BucketFileSpec]


class ModelFileSpec(TypedDict):
    path: str
    size: int
    sha256: str
    gitBlob: str


class ModelManifestSpec(TypedDict):
    id: str
    revision: str
    files: list[ModelFileSpec]


class SemanticManifestSpec(TypedDict):
    bucket: BucketManifestSpec
    model: ModelManifestSpec


MANIFEST: SemanticManifestSpec = json.loads(Path(__file__).with_name("manifest.json").read_text(encoding="utf-8"))


class AssetError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def emit_event(**fields: object) -> None:
    print("PROMPT_IDE " + json.dumps(fields, ensure_ascii=False), flush=True)


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def data_hashes(directory: Path) -> dict[str, str]:
    return {entry["path"]: sha256(directory / entry["path"]) for entry in MANIFEST["bucket"]["files"]}


def validate_dataset(directory: Path, *, verify_hashes: bool = True) -> None:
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


def model_file_matches(path: Path, entry: Mapping[str, object], *, verify_hash: bool = True) -> bool:
    size = entry.get("size")
    if not path.is_file() or type(size) is not int or path.stat().st_size != size:
        return False
    if not verify_hash:
        return True
    expected_sha256 = entry.get("sha256")
    if isinstance(expected_sha256, str):
        return sha256(path) == expected_sha256
    sha = hashlib.sha1(usedforsecurity=False)
    sha.update(f"blob {size}\0".encode("ascii"))
    sha.update(path.read_bytes())
    return sha.hexdigest() == entry.get("gitBlob")


def validate_model(directory: Path, *, verify_hashes: bool = False) -> None:
    for entry in MANIFEST["model"]["files"]:
        path = directory / entry["path"]
        if not model_file_matches(path, entry, verify_hash=verify_hashes):
            raise AssetError("MODEL_UNAVAILABLE", f"模型文件缺失或不完整：{path.name}")
