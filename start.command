#!/bin/zsh
cd -- "${0:A:h}" || exit 1
if ! command -v node >/dev/null 2>&1; then
  print 'Node.js 24 이상을 설치한 뒤 다시 실행하세요.'
  exit 1
fi
exec npm start
