const { withDangerousMod, withXcodeProject } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const WIDGET_TARGET_NAME = 'ExpoWidgetsTarget';
const WIDGET_SOURCE_FILE = 'CheapestGasWidget.swift';

function writeWidgetSources(platformProjectRoot) {
  const targetDir = path.join(platformProjectRoot, WIDGET_TARGET_NAME);
  if (!fs.existsSync(targetDir)) return;

  const srcFile = path.join(__dirname, 'ios/FuelUpWidgets', WIDGET_SOURCE_FILE);
  const destFile = path.join(targetDir, WIDGET_SOURCE_FILE);
  fs.copyFileSync(srcFile, destFile);

  // Remove legacy blank PriceDropActivity Home Screen widget if generated.
  const legacyBlankWidget = path.join(targetDir, 'PriceDropActivity.swift');
  if (fs.existsSync(legacyBlankWidget)) {
    fs.unlinkSync(legacyBlankWidget);
  }

  // Register both our native SwiftUI Home/Lock Screen widget and Expo's Live Activity.
  const indexSwift = `import WidgetKit
import SwiftUI
internal import ExpoWidgets

@main
struct ExportWidgets0: WidgetBundle {
  var body: some Widget {
    CheapestGasWidget()
    WidgetLiveActivity()
  }
}
`;
  fs.writeFileSync(path.join(targetDir, 'index.swift'), indexSwift);
}

module.exports = function withFuelUpWidgets(config) {
  config = withDangerousMod(config, [
    'ios',
    async (mod) => {
      writeWidgetSources(mod.modRequest.platformProjectRoot);
      return mod;
    },
  ]);

  config = withXcodeProject(config, (mod) => {
    const project = mod.modResults;
    const targets = project.pbxNativeTargetSection();
    const targetUuid = Object.keys(targets).find(
      (key) => targets[key]?.name?.replaceAll('"', '') === WIDGET_TARGET_NAME
    );
    if (!targetUuid) return mod;

    const groupKey = project.findPBXGroupKey({ name: WIDGET_TARGET_NAME });
    const filePath = `${WIDGET_TARGET_NAME}/${WIDGET_SOURCE_FILE}`;
    if (!project.hasFile(filePath)) {
      project.addSourceFile(filePath, { target: targetUuid }, groupKey);
    }
    return mod;
  });

  return config;
};
