/** 宿主输入定位契约；运行时由 frontend/src/comfy/hostInputs.ts 实现。 */
export interface HostTarget {
  workflowId: string;
  /** 根图节点 ID，或宿主提供的子图定位 ID；不可用执行时节点 ID 代替。 */
  nodeLocatorId: string;
  /** 节点的精确宿主 type；用于阻止复制、替换或跨标签页后的误写。 */
  expectedNodeType: string;
  inputName: string;
}

export type HostInputValue = string | number | boolean;

export interface HostInputs {
  readHostInput(target: HostTarget): HostInputValue;
  /** 与写入使用同一套目标、连线、类型及选项检查，本方法不改变值。 */
  validateHostInput(target: HostTarget, value: HostInputValue): void;
  applyHostInput(target: HostTarget, value: HostInputValue): void;
}
