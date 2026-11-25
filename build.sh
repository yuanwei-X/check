#!/usr/bin/env sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cargo build --manifest-path "$here/core/Cargo.toml" --target wasm32-unknown-unknown --release
cp "$here/core/target/wasm32-unknown-unknown/release/deck_pie_core.wasm" "$here/web/card-pie-core.wasm"
echo "[build] $here/web/card-pie-core.wasm"
