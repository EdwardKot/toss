import assert from "node:assert/strict";
import test from "node:test";
import {
  canUseFileSystemPhotoPicker,
  isSupportedPhoto,
  openFilesWithFileSystemPicker,
} from "./photo-picker.js";

test("recognizes the supported original photo formats", () => {
  assert.equal(isSupportedPhoto({ name: "IMG_0001.JPG", type: "image/jpeg" }), true);
  assert.equal(isSupportedPhoto({ name: "IMG_0002.HEIC", type: "" }), true);
  assert.equal(isSupportedPhoto({ name: "notes.txt", type: "text/plain" }), false);
  assert.equal(isSupportedPhoto({ name: "vector.svg", type: "image/svg+xml" }), false);
});

test("opens an unrestricted multi-file filesystem picker and returns files unchanged", async () => {
  const doc = { name: "report.pdf", type: "application/pdf" } as File;
  let receivedOptions: unknown;
  const pickerWindow = {
    showOpenFilePicker: async (options: unknown) => {
      receivedOptions = options;
      return [{ getFile: async () => doc }];
    },
  } as unknown as Window;

  assert.equal(canUseFileSystemPhotoPicker(pickerWindow), true);
  assert.deepEqual(await openFilesWithFileSystemPicker(pickerWindow), [doc]);
  assert.deepEqual(receivedOptions, {
    multiple: true,
  });
});
