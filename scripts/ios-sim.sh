#!/bin/bash
# Fast, persistent-cache iOS Simulator build and optional install.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${1:-}" == --help ]]; then
  echo 'Usage: npm run ios:sim -- [simulator-udid] [--release] [--install]'
  exit 0
fi

udid=""
config="Debug"
install=false
for arg in "$@"; do
  case "$arg" in
    --release) config="Release" ;;
    --install) install=true ;;
    *) udid="$arg" ;;
  esac
done

if [[ -z "$udid" ]]; then
  udid="$(xcrun simctl list devices booted | awk -F '[()]' '/Booted/ { print $2; exit }')"
fi
if [[ -z "$udid" ]]; then
  echo 'No booted simulator found. Pass a simulator UDID or boot one first.' >&2
  exit 1
fi

derived_data="${FUELUP_SIM_DERIVED_DATA:-$HOME/Library/Caches/FuelUpSimDerivedData}"
mkdir -p "$derived_data"
jobs="${FUELUP_BUILD_JOBS:-$(sysctl -n hw.physicalcpu)}"
app_path="$derived_data/Build/Products/${config}-iphonesimulator/FuelUp.app"

started=$SECONDS
xcodebuild \
  -workspace ios/FuelUp.xcworkspace \
  -scheme FuelUp \
  -configuration "$config" \
  -sdk iphonesimulator \
  -destination "id=$udid" \
  -derivedDataPath "$derived_data" \
  -parallelizeTargets -jobs "$jobs" \
  -showBuildTimingSummary \
  CODE_SIGN_IDENTITY="-" \
  COMPILER_INDEX_STORE_ENABLE=NO \
  ONLY_ACTIVE_ARCH=YES \
  build
echo "Simulator ${config} build completed in $((SECONDS - started)) seconds: $app_path"

if [[ "$install" == true ]]; then
  xcrun simctl install "$udid" "$app_path"
fi
