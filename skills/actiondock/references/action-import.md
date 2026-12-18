# 将现有 CLI 和 HTTP API 转换为原生 Action

在目标 Action Package 中使用 `ad action import <file>`。文件可提供一批动作映射，也可以提供 OpenAPI 3 JSON 文档。用 `-` 从标准输入读取。转换器会生成可编辑的 TypeScript 源码，登记 `actiondock.json` 并刷新类型声明。生成的 Action 通过现有执行、授权、构建和 Skill 导出流程交付。

## 准备转换输入

- 对 CLI，阅读使用说明和成功输出示例。把可信程序、子命令和固定选项写入 `process` 映射。只开放该操作需要的业务参数。优先选择程序正式提供的 JSON 输出。
- 对 HTTP，依据文档声明方法、目标、路径和响应结构。已有 OpenAPI 时，按 `operationId` 筛选。已有 cURL 时，用字段占位符替换准备开放的值，用配置键占位符替换认证值，再补齐输入输出契约。
- 从文档或已知成功输出确定契约。契约或副作用未知时，先向工具维护者核实。为有副作用的动作设置 `sideEffects: true`。生成器对写入操作发出后的未知结果禁止重放。
- 执行 `ad action import <file> --dry-run` 核对动作名称、目标、配置键和副作用。可追加 `--json` 供程序读取结果。预览不调用原程序或源 API，也不写入工程。
- 核对后去掉 `--dry-run` 生成，再通过 `ad validate` 校验工程，并使用 `ad describe` 检查面向调用者的契约。

## 动作映射

顶层对象包含 `actions` 数组。每项包含 `id`、`description`、`inputSchema`、`outputSchema`、`sideEffects`，以及一种执行映射。入参使用对象类型，声明 `properties` 和 `required`，并设置 `additionalProperties: false`。输出模式须声明实际类型。输出为文本时使用 `{"type":"string"}`。CLI 与 HTTP 映射可以放在同一批次。

```json
{
  "actions": [
    {
      "id": "get-order",
      "description": "查询订单详情",
      "inputSchema": {
        "type": "object",
        "properties": { "orderId": { "type": "string" } },
        "required": ["orderId"],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "properties": { "id": { "type": "string" } },
        "required": ["id"]
      },
      "sideEffects": false,
      "http": {
        "method": "GET",
        "url": "https://orders.example.com/orders/{orderId}",
        "headers": { "Authorization": { "config": "ORDER_TOKEN", "prefix": "Bearer " } },
        "output": "json"
      }
    },
    {
      "id": "list-prs",
      "description": "查询仓库的拉取请求",
      "inputSchema": {
        "type": "object",
        "properties": { "repo": { "type": "string" } },
        "required": ["repo"],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": { "title": { "type": "string" } },
          "required": ["title"]
        }
      },
      "sideEffects": false,
      "process": {
        "executable": "gh",
        "args": ["pr", "list", { "flag": "--repo", "input": "repo" }, "--json", "title"],
        "env": { "GH_TOKEN": { "config": "GITHUB_TOKEN" } },
        "output": "json"
      }
    }
  ]
}
```

- HTTP 支持 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`。使用 HTTPS 或本机回环 HTTP。目标地址固化在源码中，路径模板中的字段应为必填值。使用 `query` 和 `body` 的 `{ "input": "field" }` 绑定查询参数和 JSON 对象属性。`headers` 通过 `config` 引用凭据，可附加 `prefix`。目标和方法不能作为调用入参。可通过 `successStatus` 指定唯一的成功状态码，省略时接受 2xx。
- CLI 使用 `args` 数组。字符串为固定参数，`{ "input": "field" }` 为位置参数，`{ "input": "field", "flag": "--flag" }` 传递带值选项。布尔开关在此对象加上 `"switch": true`。`env` 将宿主配置键映射到指定环境变量。明确约束允许的选项值和位置参数，尤其是文件名、配置路径和可能改变程序行为的值。
- 两种映射均使用 `output` 指定 `json` 或 `text`。可用 `timeoutMs` 和 `maxOutputBytes` 调整执行时限及输出上限。
- cURL 模式把 `http` 换成字符串字段 `curl`，并在动作顶层声明 `output`。例如 `curl 'https://orders.example.com/orders/{orderId}' -H 'Authorization: Bearer {ORDER_TOKEN}'`。支持确定可映射的单条请求，动态值使用占位符。转换阶段只解析文本。管道、重定向、命令替换、文件引用和明文凭据应先从模板中移除。

## OpenAPI 文件

- 使用 `ad action import api.json --operation getOrder listOrders --dry-run` 选择一组 `operationId`。省略 `--operation` 时检查文档中的全部操作。
- 导入面向固定 HTTPS 或回环 HTTP 服务、路径及查询参数、JSON 对象请求体、单一 2xx JSON 响应和 Bearer 认证的操作。转换器按服务基地址和认证方案生成凭据键。可通过本地引用复用受支持的定义。遇到不兼容的操作、远程引用或无法映射的契约时，转换会报错。可选择受支持的操作，或者改用动作映射表达具体需求。

## 凭据、导入和远端授权

- 在执行宿主通过 `ad config set <KEY> --browser` 配置预览中的敏感键。转换输入只包含键名。已有同名配置必须兼容敏感字符串声明。
- 应用时按整批校验，发现动作、生成类型或文件冲突时停止。导入不会覆盖已有动作。对生成后的实现可直接编辑源码和清单，使用现有的类型生成命令刷新类型。
- 默认在独立业务包中整理要共享的动作。在拥有 CLI、凭据和网络访问能力的宿主加载该包。用服务现有的单动作授权选定 `包ID/动作ID`，然后由远端 Profile 或 MCP 客户端连接该服务。整包授权覆盖其新增动作。
- 有副作用的动作进入执行后，如果超时且结果无法确认，调用可能返回 `SERVICE_RESULT_UNKNOWN`。先核对目标系统或程序的状态，再决定如何处理。禁止自动重试。

服务授权与远端接入参数见 [命令行参考](cli.md#远程微服务与协议适配-ad-serve-ad-mcp-ad-profile)。
