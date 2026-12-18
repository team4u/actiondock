# 变更登记说明

本文件登记尚未随版本发布、但需提前向使用方透出的接口变更。正式发版时，发版脚本按 [版本发布与分发规范](/release.md) 从 Git 提交提炼完整变更明细并装配发布说明；本文件仅承载未发布变更的先行登记，发版后对应条目随之移除。

---

## 未发布变更

### 新增

- `ad serve` 内置 Web 控制台，`ad console` 可按需打开本机共享实例。`ad serve --managed <name>` 支持角色、独立 Token、批量授权、接入配置复制及操作审计。`ad config set --browser` 共用前端样式和构建，继续由当前 CLI 进程处理录入。

- `@actiondock/sdk` 新增公开导出 `decodeStateKeyLoose(fullKey, onAmbiguous?)`：宽松解析复合状态键。解码失败（多冒号歧义）时不抛错，回退为整串裸键处理；可选 `onAmbiguous` 回调供调用方注入告警通道。属于向后兼容的新增，包运行时、独立命令与 CLI 状态命令的「失败按裸键处理」回退已统一收敛至该函数。

### 破坏性变更

- `@actiondock/core` 的 `PackageGraph` 接口与 `DefaultPackageGraph` 实现已删除公共字段 `visiblePlaybooks`，构造函数相应收窄参数列表。该字段在基线仓内外均无读取方，属死代码清除；对第三方属破坏性变更，如有外部代码读取该字段，请改由包清单的 `playbooks` 声明自行获取可见规程。
