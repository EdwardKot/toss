import assert from "node:assert/strict";
import test from "node:test";
import {
  canUseFileSystemPhotoPicker,
  isSupportedPhoto,
  openPhotosWithFileSystemPicker,
} from "./photo-picker.js";

test("recognizes the supported original photo formats", () => {
  assert.equal(isSupportedPhoto({ name: "IMG_0001.JPG", type: "image/jpeg" }), true);
  assert.equal(isSupportedPhoto({ name: "IMG_0002.HEIC", type: "" }), true);
  assert.equal(isSupportedPhoto({ name: "notes.txt", type: "text/plain" }), false);
  assert.equal(isSupportedPhoto({ name: "vector.svg", type: "image/svg+xml" }), false);
});

test("opens an image-filtered filesystem picker and returns its files unchanged", async () => {
  const photo = { name: "IMG_20260812_123456.jpg", type: "image/jpeg" } as File;
  let receivedOptions: unknown;
  const pickerWindow = {
    showOpenFilePicker: async (options: unknown) => {
      receivedOptions = options;
      return [{ getFile: async () => photo }];
    },
  } as unknown as Window;

  assert.equal(canUseFileSystemPhotoPicker(pickerWindow), true);
  assert.deepEqual(await openPhotosWithFileSystemPicker(pickerWindow), [photo]);
  assert.deepEqual(receivedOptions, {
    excludeAcceptAllOption: true,
    multiple: true,
    startIn: "pictures",
    types: [{
      description: "照片",
      accept: {
        "image/*": [
          ".jpg",
          ".jpeg",
          ".png",
          ".webp",
          ".heic",
          ".heif",
          ".avif",
          ".gif",
        ],
      },
    }],
  });
});
