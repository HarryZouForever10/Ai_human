# VoxEMW 本机启停

本文适用于这台 Linux 工作站上已部署的 RTX 4090 版本。用部署时的用户打开终端，进入项目目录。

```bash
cd /home/p3/code_projects/VoxEMW/VoxEMW
```

启动语音管线需要项目根目录 `.env.local` 中的 `DEEPSEEK_API_KEY`。如果此前暂停的 Qwen 已重新启动，先停止它以释放显存。

```bash
systemctl --user stop qwen35-9b.service
```

## 启动

```bash
bash logs/start-local.sh start
bash logs/start-local.sh status
```

打开 [http://localhost:8000](http://localhost:8000)。启动脚本会拉起网页网关、SoulX 数字人渲染、视觉和语音管线四个后台服务。网页可能先于模型就绪。等语音管线日志出现 `Uvicorn running`、渲染日志出现 `SoulX 渲染服务就绪` 后，再刷新网页开始对话。

```bash
journalctl --user -u voxemw-pipeline.service -u voxemw-avatar.service -n 50 -f
```

按 `Ctrl+C` 退出日志查看，服务会继续运行。

## 另一台电脑使用麦克风

通过网线访问时，语音输入需要浏览器信任的 HTTPS。把运行主机上的 `logs/lan-tls/voxemw-lan-ca.cer` 复制到 Windows 电脑。在证书所在目录打开 PowerShell，运行以下命令，将本地证书加入当前用户的受信任根证书存储。

```powershell
certutil -user -addstore Root .\voxemw-lan-ca.cer
```

重新打开 Edge 或 Chrome，进入 [https://192.168.137.223:9443](https://192.168.137.223:9443)，点击「语音」和「开启麦克风」，在浏览器提示时选择允许。如果已经拒绝过，请从地址栏左侧的网站权限中将麦克风设为允许。Windows 的「设置 → 隐私和安全性 → 麦克风」也要允许桌面应用访问麦克风。

## 人物配置和切换

当前默认人物登记在 `logs/assistant-local.yaml` 的 `personas` 段。柳智敏的人设文件是 `personas/karina.md`，参考录音是 `sound_mp3/karina_reference.wav`。下拉框中的「张元英」对应 `personas/jixia.md`，使用 `sound_mp3/wony_reference.wav`。

在网页底部点击「导入人物」并选择 Markdown 文件。配置文件可以用下面的格式。省略顶部配置时，文件名会作为显示名，正文会作为对话设定。

```markdown
---
name: 新人物
---
你叫新人物。用自然的中文口语和用户聊天。
```

导入后会打开该人物的新对话，底部下拉框可以切换人物。每段对话记住自己的人物，从文字侧栏切回旧对话即可继续聊。导入的人物保存在当前浏览器，当前部署的语音模型沿用主机设置的声音，人物照片仍通过「上传人物照片」更换。

## 停止

```bash
bash logs/start-local.sh stop
bash logs/start-local.sh status
```

停止后四项状态通常都显示为 `inactive`。如果某项在停止时正处于自动重启等待中，可以直接停止四个服务。

```bash
systemctl --user stop voxemw-gateway.service voxemw-avatar.service voxemw-vision.service voxemw-pipeline.service
```

需要切回 Qwen 时，等 VoxEMW 停止后再启动它。

```bash
systemctl --user start qwen35-9b.service
```
