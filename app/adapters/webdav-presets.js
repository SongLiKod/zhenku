/**
 * WebDAV 服务预设。
 *
 * WebDAV 是标准协议，同一个适配器已经可以访问大量服务。
 * 这里只提供设置页的地址模板、认证提示和注意事项，不改变适配器行为。
 */
export const WEBDAV_PRESETS = [
  {
    id: 'custom',
    label: '自定义 WebDAV',
    name: 'WebDAV',
    url: '',
    urlHint: 'https://example.com/webdav/',
    usernameHint: 'WebDAV 用户名',
    passwordHint: 'WebDAV 密码 / 应用专用密码',
    hint: '填写完整的 WebDAV 目录地址；首次上传会自动创建子目录。',
    notes: '需要服务端允许 WebDAV 方法：PROPFIND / MKCOL / PUT / GET / HEAD / DELETE / MOVE。',
    steps: [
      '确认你的服务商或 NAS 已开启 WebDAV，并拿到完整的 WebDAV 目录地址。',
      '把地址填入「WebDAV 地址」；地址必须包含目录，例如 <code>https://host/dav/</code>。',
      '在服务商后台创建应用专用密码（没有就使用登录密码），填入「用户名」和「密码」。',
      '点击「添加」保存，然后在后端卡片上点「测试」确认可访问。'
    ]
  },
  {
    id: 'jianguoyun',
    label: '坚果云',
    name: '坚果云',
    url: 'https://dav.jianguoyun.com/dav/',
    urlHint: 'https://dav.jianguoyun.com/dav/',
    usernameHint: '坚果云账号邮箱',
    passwordHint: '应用密码（设置 → 安全 → 第三方应用管理）',
    hint: '坚果云根地址固定为 https://dav.jianguoyun.com/dav/，不要填写尚未创建的 /zhenku 等路径。',
    notes: '坚果云会限制 WebDAV 请求频率；出现 BlockedTemporarily 时请等待一段时间，或暂时切换到其它后端。',
    steps: [
      '打开 <a href="https://www.jianguoyun.com/" target="_blank" rel="noopener">jianguoyun.com</a> 并登录。',
      '点击右上角头像 →「账户信息」→「安全选项」→「第三方应用管理」→「添加应用密码」。',
      '复制生成的应用密码（只显示一次）。',
      '「WebDAV 地址」保持 <code>https://dav.jianguoyun.com/dav/</code>。',
      '「用户名」填坚果云登录邮箱，「密码」填刚复制的应用密码。',
      '点击「添加」保存，再点后端卡片上的「测试」。'
    ]
  },
  {
    id: 'nextcloud',
    label: 'Nextcloud',
    name: 'Nextcloud',
    url: 'https://your-nextcloud.example.com/remote.php/dav/files/your-username/',
    urlHint: 'https://cloud.example.com/remote.php/dav/files/用户名/',
    usernameHint: 'Nextcloud 用户名',
    passwordHint: '登录密码或应用密码',
    hint: '路径必须包含 /remote.php/dav/files/<用户名>/，末尾保留斜杠。',
    notes: '建议在 Nextcloud「设置 → 安全 → 应用密码」创建专用密码；服务器需启用 WebDAV。',
    steps: [
      '打开你的 Nextcloud 地址并登录。',
      '点击右上角头像 →「设置」→「安全」→「创建新的应用密码」，复制生成的密码。',
      '把地址模板中的 <code>your-nextcloud.example.com</code> 换成你的域名，<code>your-username</code> 换成 Nextcloud 用户名。',
      '「用户名」填 Nextcloud 用户名，「密码」填应用密码。',
      '点击「添加」保存，再点「测试」。'
    ]
  },
  {
    id: 'synology',
    label: '群晖 DSM / Synology',
    name: '群晖 NAS',
    url: 'https://your-nas.example.com:5006/',
    urlHint: 'https://nas.example.com:5006/ 或 http://nas.example.com:5005/',
    usernameHint: 'DSM 用户名',
    passwordHint: 'DSM 密码',
    hint: '在套件中心安装并启用 WebDAV Server；HTTPS 默认 5006，HTTP 默认 5005。',
    notes: '建议只在内网或 VPN / Tailscale 中开放 WebDAV 端口，并启用 HTTPS。',
    steps: [
      '登录群晖 DSM，打开「套件中心」，安装并打开「WebDAV Server」。',
      '在 WebDAV Server 中勾选启用 HTTP（默认 5005）或 HTTPS（默认 5006）。',
      '把「WebDAV 地址」改成 <code>https://你的NAS地址:5006/</code> 或 <code>http://你的NAS地址:5005/</code>。',
      '「用户名」「密码」填 DSM 登录账号和密码。',
      '点击「添加」保存，再点「测试」；建议只在局域网 / VPN 使用。'
    ]
  },
  {
    id: 'seafile',
    label: 'Seafile',
    name: 'Seafile',
    url: 'https://your-seafile.example.com/seafdav/',
    urlHint: 'https://seafile.example.com/seafdav/',
    usernameHint: 'Seafile 登录邮箱',
    passwordHint: 'Seafile 密码',
    hint: 'Seafile 的 WebDAV 地址通常是 /seafdav/，需要服务端开启 WebDAV。',
    notes: '部分 Seafile 版本对 PROPFIND 深度和 MOVE 支持有限，重命名可能失败。',
    steps: [
      '打开你的 Seafile 地址并登录。',
      '确认服务端已启用 WebDAV（地址通常以 <code>/seafdav/</code> 结尾）。',
      '把「WebDAV 地址」改成 <code>https://你的Seafile地址/seafdav/</code>。',
      '「用户名」填 Seafile 登录邮箱，「密码」填登录密码。',
      '点击「添加」保存，再点「测试」。'
    ]
  },
  {
    id: 'cloudreve',
    label: 'Cloudreve',
    name: 'Cloudreve',
    url: 'https://your-cloudreve.example.com/dav/',
    urlHint: 'https://cloudreve.example.com/dav/',
    usernameHint: 'Cloudreve 登录邮箱',
    passwordHint: 'Cloudreve 密码或 WebDAV 密码',
    hint: '在 Cloudreve 设置中开启 WebDAV，并使用 WebDAV 账号登录。',
    notes: 'Cloudreve 不同版本的 WebDAV 路径可能是 /dav/；如返回 404，请以站点设置为准。',
    steps: [
      '登录 Cloudreve 管理端，进入「设置」→「WebDAV」，开启 WebDAV。',
      '创建或查看 WebDAV 账号和密码（不是普通登录密码时以站点设置为准）。',
      '把「WebDAV 地址」改成 <code>https://你的Cloudreve地址/dav/</code>。',
      '填写 WebDAV 用户名和密码。',
      '点击「添加」保存，再点「测试」；返回 404 时请核对站点实际 WebDAV 路径。'
    ]
  },
  {
    id: 'alist',
    label: 'AList / OpenList（聚合网盘）',
    name: 'AList 网盘聚合',
    url: 'http://127.0.0.1:5244/dav/',
    urlHint: 'http://NAS地址:5244/dav/',
    usernameHint: 'AList 用户名',
    passwordHint: 'AList 密码',
    hint: '先用 AList / OpenList 添加网盘，再在这里填写 AList 账号；WebDAV 路径通常是 /dav/。',
    notes: '通过 AList 可间接使用阿里云盘、夸克、百度网盘、123 云盘、天翼云盘、蓝奏云、OneDrive、Google Drive、S3 等驱动，具体取决于 AList 驱动与账号权限。AList 是非官方聚合层，接口可能随驱动更新失效。',
    steps: [
      '先部署 AList 或 OpenList（可运行在 NAS、电脑或服务器），参考 <a href="https://alist.nn.ci/zh/" target="_blank" rel="noopener">AList 文档</a>。',
      '登录 AList 后台 →「存储」→「添加存储」，添加阿里云盘、夸克、百度网盘、123 云盘、天翼、蓝奏、OneDrive、Google Drive 等驱动。',
      '确认 AList 的 WebDAV 已启用，浏览器访问 <code>http://AList地址:5244/dav/</code> 能看到目录。',
      '在帧库「WebDAV 地址」填 <code>http://AList地址:5244/dav/</code>。',
      '「用户名」「密码」填 AList 后台账号，不是底层网盘账号。',
      '点击「添加」保存，再点「测试」。'
    ]
  },
  {
    id: 'rclone',
    label: 'rclone serve webdav',
    name: 'rclone WebDAV',
    url: 'http://127.0.0.1:8080/',
    urlHint: 'http://NAS地址:8080/',
    usernameHint: 'rclone --user 配置的用户名',
    passwordHint: 'rclone --pass 配置的密码',
    hint: '在 NAS / 电脑上运行 rclone serve webdav remote:path --addr :8080，再填写对应地址。',
    notes: 'rclone 可把 OneDrive、Google Drive、S3、SFTP、WebDAV 等远端统一暴露为 WebDAV；适合高级用户自建网关。',
    steps: [
      '在电脑或 NAS 安装 rclone，并先用 <code>rclone config</code> 配好远端（OneDrive、Google Drive、S3、SFTP 等）。',
      '运行命令：<code>rclone serve webdav 远端名:备份目录 --addr :8080 --user zhenku --pass 换成强密码</code>。',
      '确认浏览器访问 <code>http://NAS地址:8080/</code> 能打开。',
      '帧库「WebDAV 地址」填 <code>http://NAS地址:8080/</code>。',
      '用户名 / 密码填命令里的 <code>--user</code> / <code>--pass</code>。',
      '点击「添加」保存，再点「测试」。'
    ]
  },
  {
    id: 'koofr',
    label: 'Koofr',
    name: 'Koofr',
    url: 'https://app.koofr.net/dav/Koofr/',
    urlHint: 'https://app.koofr.net/dav/Koofr/',
    usernameHint: 'Koofr 登录邮箱',
    passwordHint: 'Koofr 应用密码',
    hint: '使用 Koofr 账号邮箱与应用密码；不同区域的 WebDAV 地址可能不同。',
    notes: 'Koofr 提供 WebDAV 接入，免费空间与限速以官网为准。',
    steps: [
      '打开 <a href="https://koofr.eu/" target="_blank" rel="noopener">koofr.eu</a> 注册或登录。',
      '进入账号设置 → 安全 / 应用密码，创建一个应用密码并复制。',
      '「WebDAV 地址」保持 <code>https://app.koofr.net/dav/Koofr/</code>（以官网为准）。',
      '「用户名」填 Koofr 登录邮箱，「密码」填应用密码。',
      '点击「添加」保存，再点「测试」。'
    ]
  },
  {
    id: 'pcloud',
    label: 'pCloud',
    name: 'pCloud',
    url: 'https://webdav.pcloud.com/',
    urlHint: 'https://webdav.pcloud.com/',
    usernameHint: 'pCloud 登录邮箱',
    passwordHint: 'pCloud 密码或应用密码',
    hint: 'pCloud 的 WebDAV 地址是 https://webdav.pcloud.com/；开启两步验证后需要使用应用密码。',
    notes: 'pCloud 免费空间较小，适合小规模备份。',
    steps: [
      '打开 <a href="https://www.pcloud.com/" target="_blank" rel="noopener">pcloud.com</a> 注册或登录。',
      '如果账号开启了两步验证，先在账号设置中创建应用密码；否则可以直接用登录密码。',
      '「WebDAV 地址」保持 <code>https://webdav.pcloud.com/</code>。',
      '「用户名」填 pCloud 登录邮箱，「密码」填登录密码或应用密码。',
      '点击「添加」保存，再点「测试」。'
    ]
  },
  {
    id: 'yandex',
    label: 'Yandex Disk',
    name: 'Yandex Disk',
    url: 'https://webdav.yandex.com/',
    urlHint: 'https://webdav.yandex.com/',
    usernameHint: 'Yandex 登录邮箱',
    passwordHint: 'Yandex 应用密码',
    hint: 'Yandex Disk 的 WebDAV 地址是 https://webdav.yandex.com/；建议创建应用密码。',
    notes: '部分地区访问 Yandex 可能不稳定。',
    steps: [
      '打开 <a href="https://disk.yandex.com/" target="_blank" rel="noopener">disk.yandex.com</a> 登录。',
      '进入 Yandex ID →「安全」→「应用密码」，创建并复制应用密码。',
      '「WebDAV 地址」保持 <code>https://webdav.yandex.com/</code>。',
      '「用户名」填 Yandex 登录邮箱，「密码」填应用密码。',
      '点击「添加」保存，再点「测试」。'
    ]
  },
  {
    id: 'infinicloud',
    label: 'InfiniCLOUD',
    name: 'InfiniCLOUD',
    url: 'https://your-server.teracloud.jp/dav/',
    urlHint: 'https://服务器名.teracloud.jp/dav/',
    usernameHint: 'InfiniCLOUD 用户名',
    passwordHint: 'InfiniCLOUD 密码',
    hint: '在 InfiniCLOUD 控制台开启 WebDAV，并填写分配给账号的服务器地址。',
    notes: 'InfiniCLOUD 提供较小的免费空间，适合作为补充后端。',
    steps: [
      '打开 <a href="https://infini-cloud.net/" target="_blank" rel="noopener">infini-cloud.net</a> 注册或登录。',
      '进入控制台，开启 WebDAV，并记下分配给你的服务器地址。',
      '把「WebDAV 地址」改成 <code>https://你的服务器.teracloud.jp/dav/</code>。',
      '「用户名」「密码」填 InfiniCLOUD 账号。',
      '点击「添加」保存，再点「测试」。'
    ]
  }
];

export function getWebdavPreset(id) {
  return WEBDAV_PRESETS.find((preset) => preset.id === id) || WEBDAV_PRESETS[0];
}

/** 根据已有地址尽量识别预设；识别不了就返回“自定义”。 */
export function detectWebdavPreset(url) {
  const value = String(url || '').trim().toLowerCase();
  if (!value) return 'custom';
  let host = '';
  let path = value;
  try {
    const parsed = new URL(value);
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname.toLowerCase();
  } catch {
    /* 非法地址交给适配器报错 */
  }
  if (host === 'dav.jianguoyun.com') return 'jianguoyun';
  if (host === 'app.koofr.net') return 'koofr';
  if (host === 'webdav.pcloud.com') return 'pcloud';
  if (host === 'webdav.yandex.com') return 'yandex';
  if (host.endsWith('.teracloud.jp')) return 'infinicloud';
  if (path.includes('/remote.php/dav/files/')) return 'nextcloud';
  if (path.includes('/seafdav')) return 'seafile';
  return 'custom';
}
