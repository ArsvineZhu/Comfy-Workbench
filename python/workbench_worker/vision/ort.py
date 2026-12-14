from __future__ import annotations

import importlib
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol, cast

import numpy as np
from numpy.typing import NDArray


class OrtUnavailableError(RuntimeError):
    pass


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


def _tensor_meta(node: _OrtNode) -> TensorMeta:
    shape = tuple(d if d is not None else -1 for d in node.shape)
    return TensorMeta(node.name, shape, node.type.removeprefix("tensor(").removesuffix(")"))


class _Session:
    def __init__(self, session: _RuntimeSession) -> None:
        self._session = session

    def run(self, output_names: list[str], input_feed: dict[str, NDArray[np.float32]]) -> list[NDArray[np.float32]]:
        return self._session.run(output_names, input_feed)

    def get_inputs(self) -> list[TensorMeta]:
        return [_tensor_meta(n) for n in self._session.get_inputs()]

    def get_outputs(self) -> list[TensorMeta]:
        return [_tensor_meta(n) for n in self._session.get_outputs()]

    def get_providers(self) -> list[str]:
        return self._session.get_providers()


def _runtime() -> _OrtModule:
    try:
        return cast(_OrtModule, importlib.import_module("onnxruntime"))
    except (ImportError, OSError) as exc:
        raise OrtUnavailableError("ONNX Runtime is unavailable in the workbench worker environment.") from exc


def select_providers(*, prefer_gpu: bool = True, allow_directml: bool = True) -> list[str]:
    avail = _runtime().get_available_providers()
    base = ("CoreMLExecutionProvider", "CUDAExecutionProvider", "ROCMExecutionProvider")
    order = (*base, "DmlExecutionProvider") if allow_directml else base
    return [*(p for p in order if prefer_gpu and p in avail), "CPUExecutionProvider"]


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
    ort, providers, opts = (
        _runtime(),
        select_providers(prefer_gpu=prefer_gpu, allow_directml=allow_directml),
        _runtime().SessionOptions(),
    )
    opts.intra_op_num_threads, opts.inter_op_num_threads, opts.enable_mem_pattern = (
        intra_op_num_threads,
        inter_op_num_threads,
        enable_mem_pattern,
    )
    opts.graph_optimization_level = (
        ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if graph_optimization == "all"
        else ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    )
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL if sequential else ort.ExecutionMode.ORT_PARALLEL
    for k, v in (session_configs or {}).items():
        opts.add_session_config_entry(k, v)
    try:
        sess = _Session(ort.InferenceSession(str(model_path), opts, providers))
    except Exception:
        if providers == ["CPUExecutionProvider"]:
            raise
        sess = _Session(ort.InferenceSession(str(model_path), opts, ["CPUExecutionProvider"]))
    return sess, sess.get_providers()
