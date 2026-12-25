#!/bin/bash
# 本地启动龙虎榜看板静态服务（端口 8765）。已在跑时直接提示地址。
cd "$(dirname "$0")" || exit 1
if curl -s -o /dev/null -w '%{http_code}' http://localhost:8765/index.html 2>/dev/null | grep -q 200; then
  echo "已在运行： http://localhost:8765/"
  exit 0
fi
nohup python3 -m http.server 8765 > /tmp/lhb-dashboard-server.log 2>&1 &
sleep 1
curl -s -o /dev/null -w "看板已启动： http://localhost:8765/ （HTTP %{http_code}）\n" http://localhost:8765/index.html
