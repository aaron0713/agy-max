# Colab GPU 主机

Colab 提供临时 GPU，Google Drive 保存项目。机器换了，重新连接、挂载同一个 Drive 工作目录，就能找回代码、数据和实验结果。已经运行到内存里的训练状态不会自动恢复，需要训练程序保存和加载检查点。

## 第一次使用

1. 在 macOS 上先更新核心至 v1.6.3，然后在插件市场安装「Google Colab GPU」。从「Colab GPU」页新增主机，登录有可用计算单元的 Google 账号。装有 SSH 插件时，也可以从服务器侧栏新增主机。
2. 选择 GPU，填写相对于「我的云端硬盘」的 Drive 文件夹，例如 `agy-max/实验一`。普通文件、代码和模型都放在这个目录。
3. 保存并连接。官方挂载需要在浏览器中允许该运行时访问 Drive；回到连接卡片继续。默认挂载 Colab 登录账号自己的 Drive。
4. 远端窗口中打开 `/root/workspace`。终端会使用运行时本地的 Python 虚拟环境，可以直接运行 `python`、`pip`。解释器固定路径为 `/content/.agy-colab-venv/bin/python`，保留 Colab 预装 GPU 包。
5. 实验结束后手动点「关机释放」。关闭窗口只关闭连接，默认不自动关机。高级选项可以主动开启空闲 30 分钟自动释放。

## 从旧版 SSH 插件升级

已有主机时，先更新核心，再更新「SSH 服务器」至 3.2.1。核心会尝试安装独立的 Colab 插件，并保留主机记录。主动卸载过 Colab 的用户可在插件市场手动安装。离线升级请导入完整插件合集。

如果先在 v1.6.2 上单独更新 SSH，原有机器仍可从侧栏右键菜单关机。要继续开机和管理机器，请安装「Google Colab GPU」。核对并解除开机锁只会解锁，需要时再手动开机。切换算力账号前，请先确认原账号下的运行时都已释放。

## 文件放在哪里

| 内容 | 路径 | 换机器后 |
| --- | --- | --- |
| 项目代码、原始数据、模型权重 | `~/workspace`，对应选定的 Drive 目录 | 保留已上传文件 |
| 检查点和结果 | `~/workspace/runs`，环境变量 `$AGY_OUTPUT_DIR` | 保留已上传文件 |
| Python 虚拟环境 | `/content/.agy-colab-venv` | 自动重建 |
| 解压数据、临时缓存 | `/content/agy-max`，环境变量 `$AGY_SCRATCH` | 丢弃，按项目重新生成 |
| Antigravity 聊天文件 | Drive 工作目录下的 `brain` | 保留已上传文件 |

Drive 不是本地硬盘。大量小文件随机读取适合先从 Drive 复制或解压到 `$AGY_SCRATCH`，训练时读取临时副本；结果和检查点及时写回 `$AGY_OUTPUT_DIR`。下载模型时明确指定 Drive 中的目标目录，工具自己的默认缓存通常仍在临时盘。不要把整个 `/root` 或虚拟环境软链接到 Drive。

## 恢复依赖和训练

在工作目录根部维护 `requirements.txt`。勾选高级选项「启动时安装 requirements.txt」后，每次显式连接都会用 pip 检查它及其包含的依赖文件，安装失败会阻止继续打开窗口，并保留运行时供重试。只为可信项目开启，因为安装依赖会执行代码。

```bash
cd ~/workspace
python -c 'import torch; print(torch.cuda.is_available())'
python -m pip install -r requirements.txt
# 按项目自己的参数指定检查点输出和恢复路径。
```

需要脱离 SSH 运行的训练可使用 `nohup`，把日志放在 Drive，并在程序里配置定期保存检查点：

```bash
cd ~/workspace
nohup python -u train.py > "$AGY_OUTPUT_DIR/train.log" 2>&1 < /dev/null &
echo $!
```

这个命令只解决 SSH 断开，不会让平台已回收的机器继续运行。重新分配机器后，按训练项目的 `resume` 参数加载 Drive 上的检查点。

## 连接与释放

- SSH 共享同一条受主机密钥校验的连接。连接失败后核对原运行时，后台每分钟刷新云端状态；后台重连不会申请新机器。
- 开机超时后会保存「结果未确认」。再次点击不会立即重复开机，先到 Colab 的「管理会话」核对。确认没有新机器后，可点「核对解锁」或等待 5 分钟再重试；不会自动接管或释放同账号的其他运行时。
- 手动释放时先核对算力账号和运行时，再确认 Drive 上传并卸载，最后向云端核实关机结果。若提示「待核对」，请到 Colab 管理会话中确认计费状态。Drive 曾经使用过但异常掉挂载、上传失败或状态无法确认时，会保留运行时并报错。平台自行回收、断电等不能保证最后尚未上传的文件。
- 高级 rclone 模式使用你在本机授权的 Drive remote 和自己的 OAuth 客户端，可连接另一个账号。工作目录不是访问权限边界。挂载异常时保留缓存，不自动强制卸载。
- 目前 Colab 集成仅在 macOS 启用。新运行时通常仍需重新授权 Drive；不要把它视作固定地址、永久在线的传统服务器。

设计参考：[EasyColab](https://github.com/wy51ai/easycolab)。采用「临时运行时 + Drive 文件」的划分，没有采用其按 GPU 接管/释放其他运行时或挂载失败退回本地存储的行为。
