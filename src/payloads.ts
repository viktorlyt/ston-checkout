import { Address, beginCell, Cell } from '@ton/core';

export const JETTON_TRANSFER_OP = 0x0f8a7ea5;

/** Text comment payload: 32 zero bits followed by the UTF-8 text. */
export function textComment(text: string): Cell {
  return beginCell().storeUint(0, 32).storeStringTail(text).endCell();
}

/** TEP-74 jetton transfer body. */
export function jettonTransferBody(params: {
  queryId: bigint;
  amount: bigint;
  destination: string;
  responseDestination: string;
  forwardTonAmount: bigint;
  forwardPayload?: Cell;
}): Cell {
  const builder = beginCell()
    .storeUint(JETTON_TRANSFER_OP, 32)
    .storeUint(params.queryId, 64)
    .storeCoins(params.amount)
    .storeAddress(Address.parse(params.destination))
    .storeAddress(Address.parse(params.responseDestination))
    .storeBit(false)
    .storeCoins(params.forwardTonAmount);
  if (params.forwardPayload) {
    builder.storeBit(true).storeRef(params.forwardPayload);
  } else {
    builder.storeBit(false);
  }
  return builder.endCell();
}

export function cellToBase64(cell: Cell): string {
  return cell.toBoc().toString('base64');
}
