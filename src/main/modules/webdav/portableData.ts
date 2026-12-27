// The pure validators now live in common so manual backups, the worker preview
// and the ordinary WebDAV snapshot all share exactly the same rules. This file
// keeps the existing `@main/modules/webdav/portableData` import surface.
export * from '@common/portableData'
