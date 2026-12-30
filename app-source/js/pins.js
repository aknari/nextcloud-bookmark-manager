'use strict'

//note: user pins. A pin protects a folder's name and location (Auto-Organize cannot
//rename, move or delete it, but can add bookmarks and subfolders inside), or protects a
//bookmark's tags (Auto-Tag skips it and reuses its tags as preferred vocabulary).
//Pins are stored locally per account (server + username), keyed by folder/bookmark ID,
//so they survive renames and moves made by the user and never appear on the server.

const Store = require( 'electron-store' )

let _store = null

function store() {
	
	if( !_store ) _store = new Store()
	return _store
}

function accountKey() {
	
	let creds = store().get( 'loginCredentials' ) || {}
	return String( creds.server || '' ) + '|' + String( creds.username || '' )
}

function readList( key ) {
	
	let all = store().get( key ) || {},
		list = all[ accountKey() ]
	
	return Array.isArray( list ) ? list.map( Number ).filter( n => Number.isFinite( n ) ) : []
}

function writeList( key, list ) {
	
	let all = store().get( key ) || {}
	all[ accountKey() ] = [ ...new Set( list.map( Number ).filter( n => Number.isFinite( n ) ) ) ]
	store().set( key, all )
}

function pinnedFolderIds() {
	
	return readList( 'pinnedFolders' )
}

function setPinnedFolderIds( list ) {
	
	writeList( 'pinnedFolders', list )
}

function isPinnedFolder( id ) {
	
	return pinnedFolderIds().includes( Number( id ) )
}

function togglePinnedFolder( id ) {
	
	id = Number( id )
	let list = pinnedFolderIds()
	
	if( list.includes( id ) ) list = list.filter( n => n !== id )
	else list.push( id )
	
	setPinnedFolderIds( list )
	return list.includes( id )
}

function pinnedTagBookmarkIds() {
	
	return readList( 'pinnedTagBookmarks' )
}

function setPinnedTagBookmarkIds( list ) {
	
	writeList( 'pinnedTagBookmarks', list )
}

function isPinnedTagBookmark( id ) {
	
	return pinnedTagBookmarkIds().includes( Number( id ) )
}

function togglePinnedTagBookmark( id ) {
	
	id = Number( id )
	let list = pinnedTagBookmarkIds()
	
	if( list.includes( id ) ) list = list.filter( n => n !== id )
	else list.push( id )
	
	setPinnedTagBookmarkIds( list )
	return list.includes( id )
}

//note: path of folder names from the root down to the folder id ([] for Home / -1)
function folderPath( folders, id ) {
	
	if( id == null || id === -1 || id === '-1' ) return []
	
	let byId = {}
	for( let f of ( folders || [] ) ) byId[ f.id ] = f
	
	let path = [],
		cur = id,
		guard = 0
	
	while( cur != null && cur !== -1 && cur !== '-1' && byId[ cur ] && guard++ < 100 ) {
		
		path.unshift( String( byId[ cur ].text ) )
		let p = byId[ cur ].parent_folder
		cur = ( p == null || p === -1 || p === '-1' ) ? -1 : p
	}
	
	return path
}

//note: pinned folders that live under destId, with their paths relative to destId
function pinnedPathsUnder( folders, destId ) {
	
	let result = []
	
	for( let id of pinnedFolderIds() ) {
		
		let full = folderPath( folders, id )
		if( full.length === 0 ) continue
		
		let destPath = folderPath( folders, destId )
		let destLower = destPath.map( s => s.toLowerCase() )
		let fullLower = full.map( s => s.toLowerCase() )
		
		let under = fullLower.length > destLower.length &&
			destLower.every( ( s, i ) => fullLower[ i ] === s )
		
		if( !under ) continue
		
		result.push( { id: id, path: full.slice( destLower.length ) } )
	}
	
	//note: deepest paths first so nested pins resolve to the most specific one
	result.sort( ( a, b ) => b.path.length - a.path.length )
	
	return result
}

module.exports = {
	accountKey: accountKey,
	pinnedFolderIds: pinnedFolderIds,
	setPinnedFolderIds: setPinnedFolderIds,
	isPinnedFolder: isPinnedFolder,
	togglePinnedFolder: togglePinnedFolder,
	pinnedTagBookmarkIds: pinnedTagBookmarkIds,
	setPinnedTagBookmarkIds: setPinnedTagBookmarkIds,
	isPinnedTagBookmark: isPinnedTagBookmark,
	togglePinnedTagBookmark: togglePinnedTagBookmark,
	folderPath: folderPath,
	pinnedPathsUnder: pinnedPathsUnder
}
