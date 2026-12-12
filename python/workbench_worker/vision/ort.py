"""Typed, lazy ONNX Runtime session factory (GPU-first with automatic CPU fallback)."""

from __future__ import annotations

import importlib
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol, cast

import numpy as np
from numpy.typing import NDArray


class OrtUnavailableError(RuntimeError):
    """ONNX Runtime could not be loaded."""


@dataclass(frozen=True, slots=True)
class TensorMeta:
    name: str
    shape: tuple[int | str, ...]
    elem_type: str


class OrtSession(Protocol):
    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]: ...
    def get_inputs(self) -> list[TensorMeta]: ...
    def get_outputs(self) -> list[TensorMeta]: ...
    def get_providers(self) -> list[str]: ...


class _OrtNode(Protocol):
    name: str
    shape: list[int | str | None]
    type: str


class _RuntimeSession(Protocol):
    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]: ...
    def get_inputs(self) -> list[_OrtNode]: ...
    def get_outputs(self) -> list[_OrtNode]: ...
    def get_providers(self) -> list[str]: ...


class _SessionOptions(Protocol):
    intra_op_num_threads: int
    inter_op_num_threads: int
    enable_mem_pattern: bool
    graph_optimization_level: object
    execution_mode: object

    def add_session_config_entry(self, config_key: str, config_value: str) -> None: ...


class _GraphOptimizationLevel(Protocol):
    ORT_ENABLE_ALL: object
    ORT_DISABLE_ALL: object


class _ExecutionMode(Protocol):
    ORT_SEQUENTIAL: object
    ORT_PARALLEL: object


class _OrtModule(Protocol):
    SessionOptions: Callable[[], _SessionOptions]
    InferenceSession: Callable[[str, _SessionOptions, list[str]], _RuntimeSession]
    GraphOptimizationLevel: _GraphOptimizationLevel
    ExecutionMode: _ExecutionMode

    def get_available_providers(self) -> list[str]: ...


class _Session:
    def __init__(self, session: _RuntimeSession) -> None:
        self._session = session

    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]:
        return self._session.run(output_names, input_feed)

    def get_inputs(self) -> list[TensorMeta]:
        return [_tensor_meta(node) for node in self._session.get_inputs()]

    def get_outputs(self) -> list[TensorMeta]:
        return [_tensor_meta(node) for node in self._session.get_outputs()]

    def get_providers(self) -> list[str]:
        return self._session.get_providers()


def _tensor_meta(node: _OrtNode) -> TensorMeta:
    shape = tuple(dimension if dimension is not None else -1 for dimension in node.shape)
    return TensorMeta(node.name, shape, node.type.removeprefix("tensor(").removesuffix(")"))


def _runtime() -> _OrtModule:
    try:
        return cast(_OrtModule, importlib.import_module("onnxruntime"))
    except (ImportError, OSError) as exc:
        raise OrtUnavailableError("ONNX Runtime is unavailable in the workbench worker environment.") from exc


def select_providers(*, prefer_gpu: bool = True, allow_directml: bool = True) -> list[str]:
    """Select ONNX Runtime execution providers (GPU-first, with DirectML opt-out via allow_directml=False)."""
    available = _runtime().get_available_providers()
    # DirectML runs inside the crash-isolated vision worker subprocess; pass allow_directml=False to opt out.
    gpu_order: tuple[str, ...] = (
        ("CoreMLExecutionProvider", "CUDAExecutionProvider", "ROCMExecutionProvider", "DmlExecutionProvider")
        if allow_directml
        else ("CoreMLExecutionProvider", "CUDAExecutionProvider", "ROCMExecutionProvider")
    )
    providers = [provider for provider in gpu_order if provider in available] if prefer_gpu else []
    return [*providers, "CPUExecutionProvider"]


def create_session(
    model_path: Path,
    *,
    prefer_gpu: bool = True,
    allow_directml: bool = True,
    intra_op_num_threads: int = 0,
    inter_op_num_threads: int = 0,
    enable_mem_pattern: bool = True,
    graph_optimization: Literal["all", "disable"] = "all",
    sequential: bool = True,
    session_configs: dict[str, str] | None = None,
) -> tuple[OrtSession, list[str]]:
    ort = _runtime()
    providers = select_providers(prefer_gpu=prefer_gpu, allow_directml=allow_directml)
    options = ort.SessionOptions()
    options.intra_op_num_threads = intra_op_num_threads
    options.inter_op_num_threads = inter_op_num_threads
    options.enable_mem_pattern = enable_mem_pattern
    if graph_optimization == "all":
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    else:
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL if sequential else ort.ExecutionMode.ORT_PARALLEL
    if session_configs is not None:
        for key, value in session_configs.items():
            options.add_session_config_entry(key, value)
    try:
        session = _Session(ort.InferenceSession(str(model_path), options, providers))
    except Exception:
        if providers == ["CPUExecutionProvider"]:
            raise
        session = _Session(ort.InferenceSession(str(model_path), options, ["CPUExecutionProvider"]))
    return session, session.get_providers()
