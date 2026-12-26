---
name: video-generation
description: 用 Muse Code 生成、编辑或续写视频，支持参考图片、视频和声音，检查 MP4 并导入剪辑项目的 sources 目录。用户提到 Muse 视频、分镜转视频、图生视频、改片或续写镜头时使用。
---

在目标项目根目录执行。需要已登录的 Muse Code（1.5.0 或以上）、可用的视频权限和 ffprobe。查看用量用 muse usage --json。未登录时让用户在本机执行 muse login，不索取登录码或密钥。

1. 核对用途、时长（4–30 秒）、画幅、声音和授权素材。把分镜写成带时间段的单条描述，逐段说明主体、动作、镜头和连续性。编辑或续写时明确哪些画面需保留。没有声音要求时指定无声。
2. 将描述写到项目的文本文件。下面的 SKILL_DIR 代表本技能的绝对目录。参考文件可选，按提示中引用的顺序列出，只传用户允许交给 Muse 的文件。先预检，检查文件名和数量。
   ```sh
   node "$SKILL_DIR/scripts/generate.mjs" --dry-run prompt.txt still.png
   ```
3. 告知可能消耗订阅额度或产生费用。只在用户已授权生成时执行一次。CLI 在独立临时目录运行，仅要求使用内置 video_generation 工具。遇到授权提示、超时、报错或未找到成片，先检查返回目录和账号的生成记录，禁止自动重试。
   ```sh
   node "$SKILL_DIR/scripts/generate.mjs" --generate prompt.txt still.png
   ```
4. 检查返回的路径、时长和尺寸，抽查开头、中间、结尾的画面及声音。向用户交付 sources 下的成片路径和检查结果。需要加入时间线时按当前剪辑项目规则导入，保留原素材。
