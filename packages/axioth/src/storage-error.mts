// Keep filesystem failures distinct from SQL, mapping and datatype errors.
export function storageError(error: unknown) {
  return error instanceof Error && (
    ('writing' in error && error.writing === true) ||
    ('code' in error && ['ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'EACCES', '53100'].includes(String(error.code))) ||
    ('errcode' in error && [10, 13, 14].includes(Number(error.errcode) & 255)) ||
    /no space left on device|disk quota exceeded|^디스크가 모자랍니다/i.test(error.message)
  );
}
