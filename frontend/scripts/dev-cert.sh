#!/usr/bin/env bash
# Makes a certificate so https://localhost:5173 works without a browser
# warning (passkeys are blocked on pages with certificate errors).
#
# Creates a small certificate authority that can ONLY sign for localhost,
# 127.0.0.1 and ::1 (X.509 name constraints), so even if its key leaked it
# couldn't be used to impersonate a real website. Files go in frontend/.cert/
# (gitignored). Import .cert/nairarail-dev-ca.crt into your browser once:
#   Chrome/Brave: Settings > Privacy and security > Security >
#   Manage certificates > Authorities > Import, tick "trust for websites".
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .cert && chmod 700 .cert && cd .cert

if [ ! -f nairarail-dev-ca.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 -sha256 \
    -keyout nairarail-dev-ca.key -out nairarail-dev-ca.crt \
    -subj "/CN=NairaRail local dev CA (localhost only)" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=critical,permitted;DNS:localhost,permitted;IP:127.0.0.1/255.255.255.255,permitted;IP:0:0:0:0:0:0:0:1/FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF" \
    2>/dev/null
fi

openssl req -newkey rsa:2048 -nodes -sha256 -keyout localhost.key -out localhost.csr -subj "/CN=localhost" 2>/dev/null
cat > localhost.ext <<'EXT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1
EXT
openssl x509 -req -in localhost.csr -CA nairarail-dev-ca.crt -CAkey nairarail-dev-ca.key -CAcreateserial \
  -out localhost.crt -days 397 -sha256 -extfile localhost.ext 2>/dev/null
rm -f localhost.csr localhost.ext
chmod 600 ./*.key
echo "Certificate ready. Import $(pwd)/nairarail-dev-ca.crt into your browser (Authorities), then restart the dev server."
