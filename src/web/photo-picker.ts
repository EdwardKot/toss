interface OpenFilePickerWindow extends Window {
  showOpenFilePicker?(options?: {
    excludeAcceptAllOption?: boolean;
    multiple?: boolean;
    startIn?: "pictures";
    types?: Array<{
      description?: string;
      accept: Record<string, string[]>;
    }>;
  }): Promise<FileSystemFileHandle[]>;
}

const PHOTO_EXTENSIONS = new Set([
  "avif",
  "gif",
  "heic",
  "heif",
  "jpeg",
  "jpg",
  "png",
  "webp",
]);

const PHOTO_MIME_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/heic",
  "image/heic-sequence",
  "image/heif",
  "image/heif-sequence",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const PHOTO_TYPES = [{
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
}];

export function canUseFileSystemPhotoPicker(pickerWindow: Window = window): boolean {
  return typeof (pickerWindow as OpenFilePickerWindow).showOpenFilePicker === "function";
}

export async function openPhotosWithFileSystemPicker(
  pickerWindow: Window = window,
): Promise<File[]> {
  const openFilePicker = (pickerWindow as OpenFilePickerWindow).showOpenFilePicker?.bind(pickerWindow);
  if (!openFilePicker) {
    throw new Error("当前浏览器不支持文件选择器");
  }

  const handles = await openFilePicker({
    excludeAcceptAllOption: true,
    multiple: true,
    startIn: "pictures",
    types: PHOTO_TYPES,
  });
  return Promise.all(handles.map((handle) => handle.getFile()));
}

export function isSupportedPhoto(file: Pick<File, "name" | "type">): boolean {
  const mime = file.type.toLowerCase();
  if (mime) {
    return PHOTO_MIME_TYPES.has(mime);
  }
  const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase();
  return extension !== undefined && PHOTO_EXTENSIONS.has(extension);
}
