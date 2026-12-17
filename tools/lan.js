/** 打印可给其他设备使用的访问地址（过滤虚拟网卡）。 */
const os = require("os");

const VIRTUAL = /vEthernet|Hyper-V|VMware|VirtualBox|Loopback|Bluetooth|WSL|Tailscale|ZeroTier|VPN/i;
const port = process.env.PORT || 8123;
let n = 0;

for (const name of Object.keys(os.networkInterfaces())) {
  for (const a of os.networkInterfaces()[name] || []) {
    if (a.family !== "IPv4" || a.internal) continue;
    if (VIRTUAL.test(name) || /^169\.254\./.test(a.address)) continue;
    const hot = a.address === "192.168.137.1" || /^本地连接\*|^Local Area Connection\*/.test(name);
    console.log(`  http://${a.address}:${port}/    (${name})${hot ? "  <- 笔记本自带热点，平板连它" : ""}`);
    n++;
  }
}

if (!n) {
  console.log("  [WARN] 没有检测到 Wi-Fi / 有线地址，笔记本可能没有连上网络。");
}
