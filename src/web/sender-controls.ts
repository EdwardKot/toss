interface SenderControlState {
  connectionReady: boolean;
  channelOpen: boolean;
  transferReady: boolean;
  sending: boolean;
}

export function canChoosePhotos(state: SenderControlState): boolean {
  return state.connectionReady && state.channelOpen && state.transferReady && !state.sending;
}
