# 红笔错题本

上传作业照片、PDF、Word 或文字，AI 自动批改；做错的题自动收进错题本，可以生成类题、导出打印。支持多人批改（同一份作业批全班）、多账号，每个账号可以接入多个 AI（任意 OpenAI 兼容接口或 Claude 接口，填域名 + API Key 即可）。

不需要安装任何依赖，只要有 Node.js 18 或更高版本。

### 批改质量与老师核对

- 多页默认勾选「合起来批改」，可以手动取消。4 页以内完整连读；整卷通常参考焦点页及前后邻页，减少重复上传。一道大题跨很多页时建议单独上传完整题目；看不到全部条件时应标为待核对。
- 题目或手写答案看不清、判断无法确认时，结果显示「待核对」。这类题不自动收入错题本，也不计入已判题数；页面同时显示待核对数量。
- 点「核对并修改」可改题干、学生答案、正确答案、解析和判定，再点「保存并采用」。核对普通批改结果时，确认为错题会收录，改为正确会移出本次收录。
- 合批时，对题号序列、题目及作答高度重合的重拍页合并计数；识别或判定不一致会保留两份证据，交给老师核对。不同作答不会仅凭题号相同就删除。
- 班级批改会同时参考老师发布的题目照片和说明。存在待核对题时，先核对，再总结和发布。修改批改结果后需要重新总结、发布。
- 图片以更高清晰度送给 AI，小字和符号识别仍可能出错。上述规则和流程测试不代表已经证明真实批改准确率提升，应使用固定试卷复测。
- 开发回归检查：运行 `npm test`，只用 Node 自带测试工具，不会调用 AI。

---

## 一、在自己电脑上运行

### 1. 安装 Node.js

到 <https://nodejs.org/zh-cn> 下载 **LTS（长期支持版）** 并安装，一路下一步即可。
国内下载慢可以用镜像：<https://registry.npmmirror.com/binary.html?path=node/>

### 2. 启动

- **Windows**：双击 `start-windows.bat`
- **Mac**：双击 `start-mac.command`（第一次如果提示“无法打开”，右键 → 打开）
- **Linux / 命令行**：在本文件夹里运行 `node server.js`

启动后会自动打开浏览器，地址是 <http://localhost:3000>。窗口里还会显示一个“局域网访问”地址（例如 `http://192.168.1.23:3000`），同一个 Wi-Fi 下的手机、其他电脑用这个地址也能打开。

> 运行时不要关掉那个黑色窗口，关掉就停止了。

### 3. 第一次使用

1. 打开网页后先**注册**。第一个注册的账号自动成为**管理员**。
2. 进入「设置」→「添加接口」，选服务商，填 **接口地址、API Key、模型名称**，保存时会自动测试连接。
3. 回到「批改作业」上传作业，选择要用的 AI，点「开始批改」。

---

## 二、添加 AI 接口

| 服务商 | 接口地址 | 说明 |
|---|---|---|
| 通义千问（阿里云百炼） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | 识图选 qwen-vl 系列 |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | 识图选 glm-4v 系列 |
| 豆包（火山方舟） | `https://ark.cn-beijing.volces.com/api/v3` | 模型名填控制台的模型名或接入点 ID |
| 硅基流动 | `https://api.siliconflow.cn/v1` | 有多种开源识图模型 |
| Kimi | `https://api.moonshot.cn/v1` | |
| DeepSeek | `https://api.deepseek.com` | 模型填 deepseek-flash，能识图，可调思考强度 |
| OpenAI | `https://api.openai.com/v1` | |
| Claude | `https://api.anthropic.com`（类型选 Claude） | |
| 中转站 / 其他 | 填对方给的地址 | 只要是 OpenAI 兼容格式都能用 |

- 模型名称以服务商控制台为准，表里只是参考。
- **批改照片和扫描件，必须选支持识图（视觉）的模型**，并勾选“支持图片”。只有文字题目时，纯文字模型也可以。
- 可以添加多个接口：比如批改用识图模型，生成类题用便宜的纯文字模型。在「设置 → 默认使用」里分别指定。
- 只填域名（如 `api.example.com`）时会自动补成 `https://api.example.com/v1`。
- API Key 用 AES-256 加密后保存在服务器上，网页里只显示开头和结尾几位。
- **管理员**添加接口时可以勾选“共享给所有账号”：其他人能用这个接口批改，但看不到 Key 和地址。

---

## 三、账号与管理

- 每个账号的错题本、批改记录、AI 接口都是独立的，互相看不到。
- 管理员在「设置 → 管理员」里可以：关闭/开启自助注册、查看各账号的错题数和 AI 调用次数、重置密码、停用账号。
- 为安全起见，普通账号只能添加 `https://` 开头的公网接口；`http://` 地址和内网地址（比如本机部署的 Ollama）只有管理员能添加。

---

## 四、班级作业：学生用手机交作业

老师在电脑上用「班级作业」页，学生在手机上用**学生端**（网址后面加 `/student`）。

1. **建班级**：「班级作业」→ 填班级名称 → 新建班级，会得到一个 6 位**班级码**和一条**学生端链接**（已经带上班级码）。把链接发到班级群。
2. **学生加入**：学生用手机打开链接，填名字（写真实姓名）和密码，点“加入班级”。以后用“已有账号”登录。学生账号只能交作业、看结果，用不了 AI 接口和设置，也看不到别的同学的作业。
3. **布置作业**：填标题、要求，可以附上题目照片和**参考答案**（学生看不到，AI 批改时以它为准），选年级、截止时间。
4. **学生交作业**：打开作业 → “拍照 / 选照片”，每页拍一张，也可以打字或传 PDF、Word。老师批改前可以重新提交。
5. **AI 批改**：在作业里点“AI 批改”，用你设置的批改模型逐份批改（费用记在老师的 AI 接口上）。点学生名字可以看照片和每题对错，批得不对可以“清除结果，重新批改这份”。
6. **AI 总结全班**：每题正确率、主要问题和讲评建议、需要关注的学生。
7. **发布结果**：点“发布结果给学生”，学生刷新就能看到自己的对错和提示。勾上“学生能看答案和解析”才会给答案。

> 学生的手机要能打开这个网站：同一个 Wi-Fi 下用启动窗口里的“局域网访问”地址（老师电脑要一直开着），或者把网站部署到云服务器（见下一节）。
> 管理员关闭“自助注册”后，学生仍然可以用班级码加入；老师账号就只能由管理员开了。

---

## 五、部署到云服务器

推荐用 Docker，把整个文件夹上传到服务器后：

```bash
docker compose up -d --build
```

数据保存在服务器上本文件夹的 `data/` 目录里。

不用 Docker 的话，服务器上装好 Node.js 后直接 `node server.js` 也可以（建议用 pm2 或 systemd 保持后台运行）。

### 配置项（环境变量）

| 变量 | 作用 | 默认 |
|---|---|---|
| `PORT` | 端口 | 3000 |
| `DATA_DIR` | 数据目录 | `./data` |
| `SECRET_KEY` | 加密 API Key 的主密钥。不填会自动生成并保存在 `data/.secret` | 自动生成 |
| `TRUST_PROXY` | 放在 Nginx / Caddy 后面时设为 `1` | 关 |
| `COOKIE_SECURE` | 配好 HTTPS 后设为 `1`，登录信息只走加密连接 | 关 |
| `AI_TIMEOUT_MS` | 单次 AI 请求超时（毫秒） | 300000 |

### 配 HTTPS（强烈建议）

公网上一定要用 HTTPS，否则密码和 API Key 会明文传输。

**Caddy**（最简单，自动申请证书）：

```
your-domain.com {
    reverse_proxy 127.0.0.1:3000
}
```

**Nginx**：

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;
    # ssl_certificate ...; ssl_certificate_key ...;

    client_max_body_size 60m;      # 多张作业照片一起上传
    proxy_read_timeout 360s;       # AI 批改可能要一两分钟
    proxy_send_timeout 360s;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}
```

配好后在 `docker-compose.yml` 里打开 `TRUST_PROXY=1` 和 `COOKIE_SECURE=1`，再 `docker compose up -d`。

> 服务器在中国大陆时，绑定域名对外提供网站需要先做 ICP 备案。

### 从本机迁移到服务器

把本机的 `data/` 文件夹整个拷到服务器上同样的位置即可，账号、错题、接口配置都会带过去（`data/.secret` 一定要一起拷，否则已保存的 API Key 无法解密）。

---

## 六、数据与备份

- 所有数据都在 `data/` 目录：`db.json`（账号、错题、配置）、`images/`（作业原图）、`.secret`（加密密钥）。
- 程序每天自动把 `db.json` 备份为 `db.json.bak`。建议定期把整个 `data/` 目录另外拷贝一份。
- 这个版本用文件存储，适合一个学校、几百个账号以内的规模。

---

## 七、常见问题

**PDF、Word、HEIF 图片打不开？**
第一次用到这些格式时，服务器会从 npmmirror（国内镜像）自动下载解析组件，之后就缓存在本地。如果服务器完全不能上网，可以手动下载以下文件放到 `public/vendor/` 对应位置：

- `public/vendor/pdfjs/build/pdf.min.js`、`pdf.worker.min.js`（pdfjs-dist 3.11.174）
- `public/vendor/mammoth/mammoth.browser.min.js`（mammoth 1.6.0）
- `public/vendor/heic2any/dist/heic2any.min.js`（heic2any 0.0.4）

**批改提示“API Key 无效”？** 检查 Key 是否复制完整、有没有余额、接口类型选对没有（Claude 的 Key 要选“Claude”类型）。

**提示“不支持图片”？** 换一个识图模型，并在接口设置里勾选“支持图片”。

**结果格式不对 / 被截断？** 题目很多时，在接口设置里把“最大输出长度”调大（如 8192），或换更强的模型。

**多人批改被限流？** 在「设置」里把“同时批几份”调小。

**用国外接口（OpenAI、Claude）连不上？** 国内网络通常无法直连，可以使用中转服务商提供的域名，填到“接口地址”即可。

---

## 八、代码结构（给改代码的人）

没有构建步骤，改完文件刷新网页即可。

| 文件 | 内容 |
|---|---|
| `server.js` | 服务端：账号、AI 接口转发（含流式）、错题和图片存储、管理员 |
| `public/index.html` | 老师端页面结构 |
| `public/student.html` | 学生端页面（手机用，网址 `/student`） |
| `public/css/app.css` | 基础样式和各页面布局 |
| `public/css/glass.css` | “Liquid Glass”主题，覆盖在 app.css 之上 |
| `public/css/student.css` | 学生端的手机样式 |
| `public/js/core.js` | 工具函数、全局状态、提示条、服务器接口、错题存储、公式排版 |
| `public/js/ai.js` | AI 调用、批改进度面板、图片预处理、思考强度 |
| `public/js/files.js` | 上传文件解析：图片 / PDF / Word / HEIC |
| `public/js/grade.js` | 批改作业：提示词、批改流程、几何配图、原图标注 |
| `public/js/book.js` | 错题本：列表、类题、导出 |
| `public/js/class.js` | 多人批改 |
| `public/js/fix.js` | 订正：只给提示，学生重新作答让 AI 判断 |
| `public/js/hw.js` | 班级作业（老师端）：班级、布置作业、AI 批改、全班总结、发布结果 |
| `public/js/student.js` | 学生端：加入班级、拍照交作业、看批改结果（和老师端共用 core.js、files.js） |
| `public/js/app.js` | 视图切换、事件绑定、登录、设置、管理员、启动 |

几个脚本是普通 `<script>`，按 `index.html` 里的顺序加载，彼此直接共用顶层的变量和函数。新增脚本时注意：

- 加载时立刻执行的代码，只能用到排在它前面的文件里定义的东西（函数里面用到的不受限制）。
- `app.js` 负责启动，必须放在最后。
- 顶层名字不要和别的文件重复，也不要用 `top`、`location`、`name` 这类浏览器自带的名字。
