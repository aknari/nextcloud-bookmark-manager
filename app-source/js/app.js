'use strict'

// Polyfill: make electron-store work in renderer (require('electron').app is not available without enableRemoteModule)
try {
	const electron = require( 'electron' )
	const remote = require( '@electron/remote' )
	if( !electron.app ) {
		electron.app = remote.app
	} else {
		// electron.app already defined
	}
} catch( e ) {
	// polyfill failed
}

const log			= require( 'electron-log' )

const i18n = require( './i18n.min' )
const { ipcRenderer, shell } = require( 'electron' )
const Store			= require( 'electron-store' )
let store
try {
	store = new Store()
} catch(e) {
	log.error( 'renderer: Store creation failed: ' + e.message )
}
const $				= require( 'jquery' )
const generate		= require( 'string-to-color' )

const path			= require( 'path' )
const fetch			= require( './fetch.min' )
const maintable		= require( './bookmark-table.min' )
const dates			= require( './dates.min' )
const modalWindow	= require( './modal.min' )
const exp 			= require( './export.min' )
const entities 		= require( './entities.min' )
const folderList	= require( './folder-list.min' )
const folderFilter	= require( './folder-filter.min' )
const serialize		= require( './serialize.min' )
const previews		= require( './previews.min' )
const pins			= require( './pins.min' )
const jqueryI18next = require( 'jquery-i18next' )
jqueryI18next.init(i18n, $)

let server 		= store.get( 'loginCredentials.server' ),
	username 	= store.get( 'loginCredentials.username' ),
	password 	= store.get( 'loginCredentials.password' ),
	firstLoad 	= true,
	modal,
	total

//note(dgmid): store for bookmarks

let bookmarks	= new Store( {name: 'bookmarks'} )



//note(dgmid): locale-aware folder name comparison (case / accent / Ñ-insensitive).
//Plain code-point compares put "Ávila" after "zoo" and misplace capitals, which
//makes alphabetised folder lists look wrong for Spanish and other Latin scripts.

const _cmpCollator = ( typeof Intl !== 'undefined' && Intl.Collator )
	? new Intl.Collator( undefined, { numeric: true, sensitivity: 'base' } )
	: null

function _cmpNameObjects( a, b ) {
	
	if( _cmpCollator ) return _cmpCollator.compare( a.text, b.text )
	
	let x = String( a.text ).toLowerCase(),
		y = String( b.text ).toLowerCase()
	
	return ( x > y ) ? 1 : ( ( x < y ) ? -1 : 0 )
}



//note(dgmid): degraded (read-only) mode — the server rejected the session (401/403).
//Show a banner and keep working from the local mirror; fetch.js blocks writes.

function showDegradedBanner() {
	
	$('#degraded-banner').addClass('visible')
	$('#degraded-banner .degraded-text').html( i18n.t('app:degraded.banner', 'Server offline or session rejected — read-only mode. Your bookmarks are safe in the local copy.') )
}

function hideDegradedBanner() {
	
	$('#degraded-banner').removeClass('visible')
}

//note(dgmid): status changes sent by fetch.js from any window (this is the main one)
ipcRenderer.on('server-status-changed', (event, status) => {
	
	if( status && status.degraded ) showDegradedBanner()
	else hideDegradedBanner()
})



//note(dgmid): fetch folders + all bookmarks from the server. If the server rejects
//the session (degraded mode), fall back to the local mirror so the app stays
//usable (read-only) instead of showing an empty table.

function loadBookmarks() {
	
	loader( 'add' )
	showSync()
	
	fetch.bookmarksApi( 'folders', '', '', function() {
		
		fetch.bookmarksApi( 'all', '', '', function( array ) {
			
			if( !Array.isArray( array ) ) {
				
				hideSync()
				
				//note(dgmid): server unreachable — load the last known mirror from disk
				if( store.get( '_serverDegraded' ) ) {
					
					let cached = bookmarks.get( 'data' )
					
					if( Array.isArray( cached ) && cached.length > 0 ) {
						
						log.info( `degraded mode: loaded ${cached.length} bookmarks from the local mirror` )
						parseBookmarks( cached )
						
					} else {
						
						log.warn( 'degraded mode: no local mirror available' )
					}
					
					showDegradedBanner()
				}
				
				return
			}
			
			parseBookmarks( array )
		})
	})
}



//note(dgmid): continue offline — no credentials needed. Load the local mirror in
//read-only mode so the user can browse, search and export until the server is
//reachable again (triggered by the login modal's "Continue offline" button).

function loadOfflineMirror() {
	
	loader( 'add' )
	
	//note(dgmid): block writes exactly like the server-rejection path
	store.set( '_serverDegraded', true )
	showDegradedBanner()
	
	let cached = bookmarks.get( 'data' )
	
	if( Array.isArray( cached ) && cached.length > 0 ) {
		
		log.info( `offline mode: loaded ${cached.length} bookmarks from the local mirror` )
		parseBookmarks( cached )
		
	} else {
		
		loader( 'remove' )
		log.warn( 'offline mode: no local mirror available' )
	}
}

//note(dgmid): the user chose "Continue offline" in the login modal
ipcRenderer.on('continue-offline', (event, message) => {
	
	loadOfflineMirror()
})



//note(dgmid): log exceptions

window.onerror = function( error, url, line ) {
	
	ipcRenderer.send( 'error-in-render', {error, url, line} )
}



//note(dgmid): populate dataTable

function parseBookmarks( array ) {
	
	total = array.length
	_rawBookmarks = array
	
	let folderList	= store.get( 'folders' ),
		allTags 	= [],
		noTag 		= i18n.t('app:sidebar.filter.untagged', 'un-tagged')
	
	//note(dgmid): collect unique tag names for the sidebar counts
	for ( let item of array ) {
		
		let uniqueTags = Array.from( new Set( item.tags ) )
		if( uniqueTags.length < 1 ) { uniqueTags.push( noTag ) }
		
		for ( let tagitem of uniqueTags ) {
			allTags.push( tagitem )
		}
	}
	
	//note(dgmid): Phase 2 — INCREMENTAL rebuild. Diff the new payload against the rows
	//already in the table (by id) and touch only what changed, in ONE batched draw.
	//This keeps sort order, selection and scroll position intact and avoids the cost
	//of clear()+re-adding thousands of rows after every refresh.
	
	let table = maintable.bookmarkTable
	
	//note(dgmid): snapshot the rows currently in the table, keyed by bookmark id
	let currentRows = new Map()
	table.rows().every(function() {
		
		let d = this.data()
		currentRows.set( d[0], d )
	})
	
	let newIds = new Set( array.map( i => i.id ) )
	
	//note(dgmid): removals — ids present in the table but gone from the server
	let toRemove = []
	for( let [ id ] of currentRows ) {
		if( !newIds.has( id ) ) toRemove.push( id )
	}
	
	//note(dgmid): additions vs updates
	let toAdd 		= [],
		toAddIds 	= [],
		toUpdate 	= []
	
	for( let item of array ) {
		
		let row = buildRow( item, folderList, noTag )
		
		if( !currentRows.has( item.id ) ) {
			
			toAdd.push( row )
			if( item.id ) toAddIds.push( item.id )
			
		} else if( !sameRow( currentRows.get( item.id ), row ) ) {
			
			toUpdate.push( { id: item.id, row: row } )
		}
	}
	
	//note(dgmid): apply removals
	for( let id of toRemove ) {
		table.row( '#row_' + id ).remove()
	}
	
	//note(dgmid): apply updates
	for( let u of toUpdate ) {
		table.row( '#row_' + u.id ).data( u.row ).invalidate()
	}
	
	//note(dgmid): batch-add all new rows in one pass
	if( toAdd.length > 0 ) {
		table.rows.add( toAdd )
	}
	
	//note(dgmid): single batched draw applies removals + updates + additions together
	table.draw( false )
	
	//note(dgmid): (re)apply favicon images on the rows whose title cell changed
	let showFavicon = store.get('tableColumns.favicon')
	if( showFavicon === undefined ) showFavicon = true
	
	let dir = store.get('dirPath')
	if( dir ) {
		
		let tpath 		= 'file://' + encodeURI( path.join( __dirname, '../assets/png/faviconTemplate.png' ) ),
			displayStyle = showFavicon ? '' : 'display:none;'
		
		for( let id of toAddIds ) applyFaviconToRow( id, tpath, dir, displayStyle )
		for( let u of toUpdate ) applyFaviconToRow( u.id, tpath, dir, displayStyle )
	}
	
	buildFolderList( folderList )
	buildTagList( allTags.sort(), noTag )
	buildFolderStrip()
	
	hideSync()
	
	if( firstLoad === true ) {
		
		setColControls()
		
		const check = require( './version.min' )
		firstLoad = false
		check.appVersion()
	}
}



//note(dgmid): mirror of the last fetched bookmark array. Local operations (delete,
//move, edit, apply tags) update this copy so the sidebar counts and the table can be
//refreshed instantly without re-downloading the whole catalogue.

let _rawBookmarks = []



//note(dgmid): multi-tag filter state — a set of selected tag names combined with
//AND (all of them) or OR (any of them) logic. 'un-tagged' is a pseudo-tag meaning
//the bookmark has no real tags.

let _selectedTags 	= [],
	_tagMode 		= 'AND'



//note(dgmid): custom DataTable search plugin for multi-tag filtering. It inspects
//the raw bookmark's tags (from the local mirror) instead of the rendered HTML.
//Only applies to the main bookmarks table; other tables (e.g. details panels)
//are passed through untouched.

$.fn.dataTable.ext.search.push( function( settings, data, dataIndex, rowData ) {
	
	if( settings.nTable && settings.nTable.id !== 'bookmarks' ) return true
	if( _selectedTags.length === 0 ) return true
	
	//note(dgmid): read the bookmark id from the ORIGINAL row data (4th argument) —
	//the search-data array (2nd argument) has an EMPTY string at column 0 because
	//the hidden ID column is configured with searchable:false (_fnFilterData stores
	//'' there), so data[0] would be '' → parseInt('') → NaN → bookmark not found →
	//every row would pass and the tag filter would never filter.
	let id 	= parseInt( rowData[0], 10 ),
		bm 	= _rawBookmarks.find( b => b.id === id )
	
	if( !bm ) return true
	
	let tags 	= bm.tags || [],
		noTag 	= i18n.t('app:sidebar.filter.untagged', 'un-tagged')
	
	let results = _selectedTags.map( t => {
		
		if( t === noTag ) return tags.length === 0
		return tags.includes( t )
	})
	
	return _tagMode === 'AND' ? results.every( Boolean ) : results.some( Boolean )
})



//note(dgmid): multi-tag helpers — toggle a tag in the selection set, re-mark the
//sidebar rows and drive the AND/OR toolbar

function getTagFilterName( el ) {
	
	if( $(el).hasClass('untagged') ) return i18n.t('app:sidebar.filter.untagged', 'un-tagged')
	
	return entities.decode( $(el).data('filter') || '' )
}

function toggleTagSelection( el ) {
	
	let name 	= getTagFilterName( el ),
		idx 	= _selectedTags.indexOf( name )
	
	if( idx >= 0 ) _selectedTags.splice( idx, 1 )
	else _selectedTags.push( name )
	
	updateTagSelectionUI()
	maintable.bookmarkTable.draw()
	updateTagToolbar()
}

function updateTagSelectionUI() {
	
	let noTag = i18n.t('app:sidebar.filter.untagged', 'un-tagged')
	
	$('.filter.tagfilter').each( function() {
		
		$(this).toggleClass( 'selected', _selectedTags.includes( entities.decode( $(this).data('filter') || '' ) ) )
	})
	
	$('.filter.untagged').toggleClass( 'selected', _selectedTags.includes( noTag ) )
}

function updateTagToolbar() {
	
	$('#tag-mode-and').toggleClass( 'active', _tagMode === 'AND' )
	$('#tag-mode-or').toggleClass( 'active', _tagMode === 'OR' )
	$('#tag-clear').prop( 'disabled', _selectedTags.length === 0 )
}

$('#tag-mode-and').click( function() {
	
	_tagMode = 'AND'
	updateTagToolbar()
	maintable.bookmarkTable.draw()
})

$('#tag-mode-or').click( function() {
	
	_tagMode = 'OR'
	updateTagToolbar()
	maintable.bookmarkTable.draw()
})

$('#tag-clear').click( function() {
	
	_selectedTags = []
	updateTagSelectionUI()
	updateTagToolbar()
	maintable.bookmarkTable.draw()
})



//note(dgmid): build one row of table data from a raw bookmark object.
//Shared by the full parse (parseBookmarks) and by the instant local updates
//(delete / move / edit / apply tags) so the row looks identical either way.

function buildRow( item, folderList, noTag ) {
	
	let taglist = ''
	
	//note(dgmid): remove duplicate tags
	let uniqueTags = Array.from( new Set( item.tags ) )
	
	if( uniqueTags.length < 1 ) { uniqueTags.push( noTag ) }
	
	for ( let tagitem of uniqueTags ) {
	
		let color,
			untagged
		
		if( tagitem === noTag ) {
			
			color		 = ''
			untagged	 = ' untagged'
			
		} else {
			
			color		 = generate(tagitem)
			untagged	 = ''
		}
		
		taglist += `<span class="tag${untagged}" title="${entities.encode(tagitem)}" style="background-color: ${color};">${entities.encode(tagitem)}</span> <span class="tagname">${entities.encode(tagitem)}</span>`
	}
		
	let created 	= item.added,
		modified 	= item.lastmodified
	
	let theFolders = ''
	
	if( item.folders.length < 2 && item.folders[0] == -1 ) {
		
		theFolders = '⋯'
	
	} else {
		
		for( let folderItem of item.folders  ) {
			
			theFolders += '<span class="folder">'
			
			if( folderItem == -1 ) {
				
				theFolders += 'Home'
			
			} else {
			
				theFolders += folderList.find(x => x.id === folderItem).text
				
			}
			
			theFolders += '</span>'
			
		}
	}
	
	return [
		item.id,
		' ',
		( item.tags && item.tags.includes('broken') ? '⚠️ ' : '' ) + htmlEntities( item.title ),
		htmlEntities( item.description ),
		item.url,
		created,
		dates.columnDate( created ),
		modified,
		dates.columnDate( modified ),
		item.folders.join(','),
		theFolders,
		taglist
	]
}



//note(dgmid): deep-compare two table rows (used by the incremental rebuild to
//decide whether a row needs updating). Rows are plain arrays of primitives.
//Columns 6 and 8 are the RENDERED date strings ("today at 15:40" etc.) which
//change as the clock advances, so they're skipped — the raw unix timestamps in
//columns 5 and 7 are what actually reflect server-side changes. Skipping them
//keeps a refresh that crosses midnight from flagging every row as "changed".

function sameRow( a, b ) {
	
	if( a.length !== b.length ) return false
	
	for( let i = 0; i < a.length; i++ ) {
		
		if( i === 6 || i === 8 ) continue
		
		if( a[i] !== b[i] ) return false
	}
	
	return true
}



//note(dgmid): prepend a favicon image to a row's title cell (shared by the full
//parse, the incremental rebuild and the instant single-row updates)

function applyFaviconToRow( id, tpath, dir, displayStyle ) {
	
	let titleCell = maintable.bookmarkTable.cell( `#row_${id}`, 2 ).node()
	
	if( titleCell ) {
		
		let fpath = 'file://' + encodeURI( dir + '/favicons/' + id + '.png' )
		
		$(titleCell).prepend(
			`<img class="favicon-icon" src="${fpath}" onerror="this.src='${tpath}';this.onerror=null;" width="16" height="16" style="vertical-align:middle;margin-right:4px;${displayStyle}"> `
		)
	}
}



//note(dgmid): sync indicator — shown while a background reconciliation runs.
//The hide is delayed so even very fast refreshes give perceivable feedback
//instead of an imperceptible flash.

let _syncTimer 		= null,
	_syncMinVisible 	= 600

function showSync() {
	
	clearTimeout( _syncTimer )
	_syncTimer = null
	$('#sync-indicator').addClass('visible')
}

function hideSync() {
	
	//note(dgmid): already scheduled — keep the pill up until the minimum time elapses
	if( _syncTimer !== null ) return
	
	_syncTimer = setTimeout( function() {
		
		_syncTimer = null
		$('#sync-indicator').removeClass('visible')
		
	}, _syncMinVisible )
}



//note(dgmid): re-render a single table row from its raw bookmark object (instant local update)

function updateBookmarkRowLocal( item, refresh ) {
	
	let rowApi = maintable.bookmarkTable.rows( '#row_' + item.id )
	
	if( rowApi.count() > 0 ) {
		
		let row 		= maintable.bookmarkTable.row( '#row_' + item.id ),
			folderList	= store.get( 'folders' ),
			noTag 		= i18n.t('app:sidebar.filter.untagged', 'un-tagged')
		
		row.data( buildRow( item, folderList, noTag ) ).invalidate().draw( false )
		
		//note(dgmid): re-apply the favicon (the title cell was replaced by .data())
		let dir = store.get('dirPath')
		if( dir ) {
			
			let showFavicon 	= store.get('tableColumns.favicon'),
				displayStyle 	= ( showFavicon === undefined || showFavicon ) ? '' : 'display:none;',
				tpath 			= 'file://' + encodeURI( path.join( __dirname, '../assets/png/faviconTemplate.png' ) )
			
			applyFaviconToRow( item.id, tpath, dir, displayStyle )
		}
	}
	
	//note(dgmid): bulk callers pass refresh=false and call refreshSidebar() once at the end
	if( refresh !== false ) refreshSidebar()
}



//note(dgmid): drop a single table row (instant local update)

function removeBookmarkRowLocal( id, refresh ) {
	
	let rowApi = maintable.bookmarkTable.rows( '#row_' + id )
	
	if( rowApi.count() > 0 ) {
		
		maintable.bookmarkTable.row( '#row_' + id ).remove().draw( false )
	}
	
	//note(dgmid): bulk callers pass refresh=false and call refreshSidebar() once at the end
	if( refresh !== false ) refreshSidebar()
}



//note(dgmid): recompute sidebar counts (All bookmarks + tags) and the folder strip
//from the local mirror, without touching the server. Used by the instant updates.

function refreshSidebar() {
	
	total = _rawBookmarks.length
	
	let allTags 	= [],
		noTag 		= i18n.t('app:sidebar.filter.untagged', 'un-tagged')
	
	for( let item of _rawBookmarks ) {
		
		let uniqueTags = Array.from( new Set( item.tags ) )
		if( uniqueTags.length < 1 ) { uniqueTags.push( noTag ) }
		
		for( let tagitem of uniqueTags ) {
			allTags.push( tagitem )
		}
	}
	
	buildTagList( allTags.sort(), noTag )
	buildFolderStrip()
}



//note(dgmid): ============================================================
// CARD GRID VIEW — alternate rendering of the filtered bookmarks.
// The DataTable stays the single source of truth (data, filters, selection);
// the grid mirrors the currently filtered + sorted rows and loads preview
// screenshots lazily from the Nextcloud server with a local disk cache.
// ============================================================

let _gridMode 		= store.get( 'viewMode' ) === 'grid',
	_gridIdxMap 	= new Map(),		// bookmark id -> DataTable data index (filtered view)
	_previewObserver = null,
	_gridLastIdx 	= null,
	_gridLastSig 	= null			// signature of the last rendered row set (skip no-op rebuilds)

function getDomain( url ) {
	
	try {
		return new URL( url ).hostname.replace( /^www\./, '' )
	} catch( e ) {
		return ''
	}
}

function gridDataIndex( id ) {
	
	let table = maintable.bookmarkTable,
		found = null
	
	table.rows().every( function( rowIdx ) {
		
		if( found === null && this.data()[0] === id ) found = rowIdx
	})
	
	return found
}

function updateGridSelection() {
	
	let table 	= maintable.bookmarkTable,
		selected = new Set( table.rows({ selected: true }).indexes().toArray() )
	
	$( '#bookmark-grid .bm-card' ).each( function() {
		
		let idx = _gridIdxMap.get( parseInt( $(this).data( 'id' ), 10 ) )
		$(this).toggleClass( 'selected', ( idx != null ) && selected.has( idx ) )
	})
}

function setGridThumb( el, src ) {
	
	$(el).html( `<img class="bm-preview" src="${src}" alt="">` )
}

function setGridFallback( el, id, url ) {
	
	let fav = previews.getFaviconUrl( id )
	
	$(el).html( `<div class="bm-thumb-fallback">
		${ fav ? `<img class="bm-favicon" src="${fav}" width="24" height="24" alt="">` : '' }
		<span class="bm-domain">${ entities.encode( getDomain( url ) ) }</span>
	</div>` )
}

function loadGridThumb( el ) {
	
	let id 		= parseInt( $(el).data( 'id' ), 10 ),
		url 	= $(el).data( 'url' ) || '',
		cached 	= previews.getPreviewPath( id, url )
	
	if( cached ) {
		
		setGridThumb( el, 'file://' + encodeURI( cached ) )
		return
	}
	
	previews.fetchPreview( id, url ).then( file => {
		
		if( file ) setGridThumb( el, 'file://' + encodeURI( file ) )
		else setGridFallback( el, id, url )
	}).catch( () => setGridFallback( el, id, url ) )
}

function observeGridThumbs() {
	
	if( !( 'IntersectionObserver' in window ) ) {
		
		$( '#bookmark-grid .bm-thumb' ).each( function() { loadGridThumb( this ) } )
		return
	}
	
	if( !_previewObserver ) {
		
		_previewObserver = new IntersectionObserver( function( entries ) {
			
			for( let en of entries ) {
				
				if( en.isIntersecting ) {
					
					_previewObserver.unobserve( en.target )
					loadGridThumb( en.target )
				}
			}
		}, { root: document.getElementById( 'bookmark-grid' ), rootMargin: '200px' } )
	}
	
	$( '#bookmark-grid .bm-thumb' ).each( function() {
		_previewObserver.observe( this )
	})
}

function refreshGridView() {
	
	if( !_gridMode ) return
	
	let table 	= maintable.bookmarkTable,
		rows 	= table.rows({ search: 'applied', order: 'current' }).data().toArray(),
		indexes = table.rows({ search: 'applied', order: 'current' }).indexes().toArray()
	
	//note(dgmid): skip no-op rebuilds (e.g. a draw that didn't change the row set)
	//so already-loaded previews aren't torn down and re-observed on every keystroke
	let sig = indexes.join( ',' )
	
	if( sig === _gridLastSig ) {
		
		updateGridSelection()
		return
	}
	
	_gridLastSig = sig
	_gridIdxMap.clear()
	
	let html = ''
	
	for( let i = 0; i < rows.length; i++ ) {
		
		let r 		= rows[i],
			id 		= r[0],
			title 	= entities.decode( String( r[2] || '(untitled)' ).replace( /<[^>]*>/g, '' ) ),
			url 	= r[4] || ''
		
		_gridIdxMap.set( id, indexes[i] )
		
		html += `<div class="bm-card" data-id="${id}" data-url="${entities.encode( url )}">
			<div class="bm-thumb" data-id="${id}" data-url="${entities.encode( url )}">
				<span class="bm-loading"></span>
			</div>
			<div class="bm-info">
				<div class="bm-title" title="${entities.encode( title )}">${entities.encode( title )}</div>
				<div class="bm-domain">${entities.encode( getDomain( url ) )}</div>
			</div>
		</div>`
	}
	
	let $grid = $( '#bookmark-grid' )
	
	$grid.html( html )
	
	//note(dgmid): only show the empty message once real data has loaded — before the
	//first fetch completes the empty grid shouldn't claim there are no bookmarks
	if( rows.length === 0 && table.rows().count() > 0 ) {
		
		$grid.append( `<div class="grid-empty">` + i18n.t( 'app:view.empty', 'No bookmarks match the current filters.' ) + `</div>` )
	}
	
	updateGridSelection()
	observeGridThumbs()
}

//note(dgmid): keep the grid in sync with every table draw (search, folder, tags, sort)

maintable.bookmarkTable.on( 'draw.dt', function() {
	
	if( _gridMode ) refreshGridView()
})

//note(dgmid): keep card highlight in sync with table selection

maintable.bookmarkTable.on( 'select.dt deselect.dt', function() {
	
	if( _gridMode ) updateGridSelection()
})

//note(dgmid): card interactions — click selects (synced with the table), double-click opens

$('#bookmark-grid').on( 'click', '.bm-card', function( e ) {
	
	let table = maintable.bookmarkTable,
		id 	= parseInt( $(this).data( 'id' ), 10 ),
		idx = gridDataIndex( id )
	
	if( idx === null ) return
	
	if( e.ctrlKey || e.metaKey ) {
		
		let node = table.rows( idx ).nodes()[0]
		
		if( node && $(node).hasClass( 'selected' ) ) {
			table.rows( idx ).deselect()
		} else {
			table.rows( idx ).select()
		}
		
	} else if( e.shiftKey && _gridLastIdx !== null ) {
		
		let indexes = table.rows({ search: 'applied', order: 'current' }).indexes().toArray(),
			a = indexes.indexOf( _gridLastIdx ),
			b = indexes.indexOf( idx )
		
		if( a !== -1 && b !== -1 ) {
			
			let from = Math.min( a, b ),
				to 	= Math.max( a, b )
			
			table.rows().deselect()
			table.rows( indexes.slice( from, to + 1 ) ).select()
		}
		
	} else {
		
		table.rows().deselect()
		table.rows( idx ).select()
	}
	
	_gridLastIdx = idx
})

$('#bookmark-grid').on( 'dblclick', '.bm-card', function() {
	
	let url = $(this).data( 'url' )
	
	if( url ) shell.openExternal( url )
})

//note(dgmid): view toggle — list (table) ⇄ cards (grid), persisted in settings

function applyViewMode() {
	
	let $grid 		= $( '#bookmark-grid' ),
		$wrapper 	= $( '#bookmarks' ).closest( '.dataTables_wrapper' )
	
	$( '#view-toggle' ).attr( 'title', i18n.t( 'app:view.toggle', 'Toggle view' ) )
	
	if( _gridMode ) {
		
		$wrapper.hide()
		$grid.addClass( 'visible' )
		$( '#view-toggle-text' ).text( i18n.t( 'app:view.list', 'List' ) )
		refreshGridView()
		
	} else {
		
		$grid.removeClass( 'visible' )
		$wrapper.show()
		$( '#view-toggle-text' ).text( i18n.t( 'app:view.cards', 'Cards' ) )
		
		maintable.bookmarkTable.columns.adjust().responsive.recalc()
	}
}

$('#view-toggle').on( 'click', function() {
	
	_gridMode = !_gridMode
	store.set( 'viewMode', _gridMode ? 'grid' : 'table' )
	applyViewMode()
})



//note(dgmid): Bookmarks table default order — “Sort Bookmarks A–Z” (View menu).
//On: the table comes up (and re-sorts) by Title with natural locale ordering.
//Off: the usual most-recent-first order. Only affects the table view, never the
//stored data — dragging a bookmark into a folder keeps working in either mode.

function applyBookmarkSortPref() {
	
	let az = !!store.get( 'sortBookmarksAZ' )
	
	try {
		
		maintable.bookmarkTable.order( az ? [ [ 2, 'asc' ] ] : [ [ 5, 'desc' ] ] ).draw()
		
	} catch( e ) {
		
		log.error( 'sort alpha: ' + e.message )
	}
}

ipcRenderer.on('sort-alpha-toggle', (event, checked) => {
	
	store.set( 'sortBookmarksAZ', !!checked )
	applyBookmarkSortPref()
})



//note: user pins — toggle from the context menus (main process) and refresh the UI

ipcRenderer.on('pin-folder', (event, id) => {
	
	pins.togglePinnedFolder( id )
	buildFolderList( store.get( 'folders' ) || [] )
})

ipcRenderer.on('pin-tag-bookmark', (event, id) => {
	
	pins.togglePinnedTagBookmark( id )
	maintable.bookmarkTable.rows().invalidate().draw( false )
})



//note(dgmid): populate folder menu — render as collapsible tree view

function buildFolderList( folders ) {
	
	$('#folderlist').empty()
	
	// Build a tree structure from the flat list using parent_folder
	function buildTree( flatList ) {
		
		let map = {},
		    roots = []
		
		// First pass: index by id
		for( let f of flatList ) {
			map[ f.id ] = { id: f.id, text: f.text, parent_folder: f.parent_folder, children: [] }
		}
		
		// Second pass: build parent-child relationships
		for( let f of flatList ) {
			
			if( f.parent_folder && f.parent_folder !== -1 && map[ f.parent_folder ] ) {
				
				map[ f.parent_folder ].children.push( map[ f.id ] )
				
			} else {
				
				roots.push( map[ f.id ] )
			}
		}
		
		// Sort alphabetically at each level (locale-aware: accents, Ñ, case)
		function sortTree( nodes ) {
			
			nodes.sort( _cmpNameObjects )
			
			for( let n of nodes ) {
				if( n.children.length ) sortTree( n.children )
			}
		}
		sortTree( roots )
		
		return roots
	}
	
	// Render tree recursively as nested <ul>/<li>
	function renderTree( nodes, depth ) {
		
		if( !nodes || nodes.length === 0 ) return ''
		
		let html = '<ul class="folder-tree">'
		
		for( let node of nodes ) {
			
			let hasChildren = node.children && node.children.length > 0
			
			html += `<li class="folder-tree-item${hasChildren ? ' has-children' : ''}" data-folder-id="${node.id}">`
			
			if( hasChildren ) {
				html += `<span class="folder-toggle" style="left:${6 + depth * 18}px;"></span>`
			}
			
			let lock = pins.isPinnedFolder( node.id )
				? `<span class="folder-pin" title="${escape(i18n.t('app:sidebar.filter.pinned', 'Pinned folder — its name and location are protected'))}">&#128274;</span>`
				: ''
			
			html += `<a href="#" class="filter folder${lock ? ' pinned' : ''}" data-id="${node.id}" data-filter="${node.id}" data-name="${escape(node.text)}" draggable="true" style="padding-left:${30 + depth * 18}px;background-position:left ${16 + depth * 18}px top 5px;">${lock}${node.text}</a>`
			
			if( hasChildren ) {
				html += renderTree( node.children, depth + 1 )
			}
			
			html += '</li>'
		}
		
		html += '</ul>'
		return html
	}
	
	let tree = buildTree( folders )
	let html = renderTree( tree, 0 )
	$('#folderlist').html( html )	//note(dgmid): re-apply the ⌘/Ctrl multi-selection highlight after every re-render
	for( let id of _multiSel ) {
		let a = $(`#folderlist .filter.folder[data-id="${id}"]`)
		if( a.length ) a.addClass( 'multiselected' )
	}
	
	//note(dgmid): a re-render must not undo an active folder search
	applyFolderFilter()
}



//note(dgmid): folder tree search — the box above the tree filters it as you type.
//folder-filter.min.js decides which rows stay and which branches open; here we only
//read the box, hand the term over, and show/hide the clear button.

function applyFolderFilter() {
	
	let term = $('#folder-search').val() || ''
	
	folderFilter.apply( $('#folderlist'), term )
	
	$('#folder-search-clear').toggle( term.trim().length > 0 )
}


//note(dgmid): expand/collapse folder tree toggle

$('#folderlist').on('click', '.folder-toggle', function(e) {
	
	e.stopPropagation()
	e.preventDefault()
	
	$(this).closest('.folder-tree-item').toggleClass('collapsed')
})



//note(dgmid): folder strip — subfolders of the current selection shown above the table.
//Cards can be clicked to navigate, dragged to be moved into another folder, and act
//as drop targets for bookmarks (and for other folders).

//note(dgmid): ⌘/Ctrl multi-selection of sidebar folders — highlighted rows can be
//dragged together into another folder (or Home) in one go.

let _multiSel = new Set()

function clearFolderMultiSel() {
	
	_multiSel.clear()
	$('#folderlist .filter.folder').removeClass( 'multiselected' )
}

function toggleFolderMultiSel( id, el ) {
	
	if( _multiSel.has( id ) ) {
		
		_multiSel.delete( id )
		el.removeClass( 'multiselected' )
		
	} else {
		
		_multiSel.add( id )
		el.addClass( 'multiselected' )
	}
}

let _dragType = null,		// 'folder' | 'bookmark'
	_dragId = null,
	_dragIds = null,		// whole ⌘/Ctrl selection being dragged at once
	_dragInvalid = null,	// Set of folder ids that can't accept a folder drop (itself + descendants)
	_justDragged = false	// guards the click handler right after a drag/drop



//note(dgmid): direct children of a folder (roots when parentId === -1), sorted by name

function getFolderChildren( folders, parentId ) {
	
	let isRoot = ( parentId === -1 )
	
	return folders
		.filter( f => {
			
			let parent = ( f.parent_folder == null || f.parent_folder === -1 || f.parent_folder === '-1' ) ? -1 : f.parent_folder
			
			return isRoot ? ( parent === -1 ) : ( parent === parentId )
		})
		.sort( _cmpNameObjects )
}



//note(dgmid): number of bookmarks directly inside each folder (from the DataTable, col 9)

function getFolderCounts() {
	
	let counts = new Map()
	
	try {
		
		maintable.bookmarkTable.rows().every(function() {
			
			let folderIds = this.data()[9]
			
			if( !folderIds ) return
			
			for( let id of String(folderIds).split(',') ) {
				
				let n = parseInt( id, 10 )
				counts.set( n, (counts.get( n ) || 0) + 1 )
			}
		})
		
	} catch( e ) {
		
		log.error( 'folder strip: count failed: ' + e.message )
	}
	
	return counts
}



//note(dgmid): render the strip.
//All Bookmarks → no strip at all, just the bookmarks.
//Home → root folders (no Home card, since we're already at Home).
//A folder → Home card + Subfolders label + its direct children cards.

function buildFolderStrip() {
	
	let folders 	= store.get( 'folders' ) || [],
		current 	= getCurrentFolder(),
		isAll 		= $('#filter-all .filter.all').hasClass( 'selected' ),
		isHomeView 	= $('#folder-home .filter.folder-home').hasClass( 'selected' ),
		html 		= ''
	
	//note(dgmid): All Bookmarks — just the bookmarks, with a Home shortcut up top
	//so navigation doesn't require jumping to the sidebar (also serves as a drop zone)
	if( isAll ) {
		
		html = `<div class="folder-card home" data-id="-1" title="${i18n.t( 'app:folderstrip.homehint', 'Move to Home (root)' )}">
					<span class="fc-icon"></span>
					<span class="fc-name">${i18n.t( 'app:button.home', 'Home' )}</span>
				</div>`
		
		$('#folder-strip')
			.html( html )
			.addClass( 'visible' )
		return
	}
	
	//note(dgmid): children of the current folder (roots when viewing Home)
	let children = getFolderChildren( folders, current )
	
	//note(dgmid): Home drop zone — hidden when viewing the Home folder itself
	if( !isHomeView ) {
		
		html += `<div class="folder-card home" data-id="-1" title="${i18n.t( 'app:folderstrip.homehint', 'Move to Home (root)' )}">
					<span class="fc-icon"></span>
					<span class="fc-name">${i18n.t( 'app:button.home', 'Home' )}</span>
				</div>`
	}
	
	if( children.length > 0 ) {
		
		//note(dgmid): counts only needed when cards are rendered
		let counts = getFolderCounts()
		
		html += `<span class="strip-label">${i18n.t( 'app:folderstrip.label', 'Subfolders' )}</span>`
		
		html += `<div class="subfolder-cards">`
		
		for( let folder of children ) {
			
			html += `<div class="folder-card" data-id="${folder.id}" draggable="true" title="${entities.encode( folder.text )}">
						<span class="fc-icon"></span>
						<span class="fc-name">${entities.encode( folder.text )}</span>
						<span class="fc-count">${counts.get( folder.id ) || 0}</span>
					</div>`
		}
		
		html += `</div>`
	}
	
	$('#folder-strip')
		.html( html )
		.addClass( 'visible' )
}



//note(dgmid): select a folder from the strip — syncs the sidebar and filters the table

function selectFolderById( id ) {
	
	id = parseInt( id, 10 )
	
	if( id === -1 ) {
		
		$('#folder-home .filter.folder-home').trigger( 'click' )
		return
	}
	
	let anchor = $(`#folderlist .filter.folder[data-id="${id}"]`)
	
	if( anchor.length ) {
		
		//note(dgmid): reveal the folder if it sits inside a collapsed subtree
		anchor.parents( '.folder-tree-item.collapsed' ).removeClass( 'collapsed' )
		
		//note(dgmid): scroll the sidebar so the selected folder is visible without manual scrolling
		try {
			anchor[0].scrollIntoView( { block: 'nearest' } )
		} catch( _e ) {}
		
		anchor.trigger( 'click' )
	}
}



//note(dgmid): full refresh after a move (same pattern as the other move/delete actions)

//note(dgmid): background reconciliation — re-read folders + all bookmarks from the
//server WITHOUT the blocking loader overlay and WITHOUT clearing the table up front.
//The current view stays interactive while the request is in flight; when the data
//arrives, parseBookmarks swaps the rows in a single batched pass.

function refreshAll() {
	
	showSync()
	
	fetch.bookmarksApi( 'folders', '', '', function() {
		
		fetch.bookmarksApi( 'all', '', '', function( array ) {
			
			if( !Array.isArray( array ) ) {
				
				//note(dgmid): fetch failed (callback receives null) — don't crash
				//parseBookmarks and don't leave the sync indicator spinning forever
				hideSync()
				return
			}
			
			parseBookmarks( array )
		})
	})
}



//note(dgmid): move a folder into another folder (or Home)

function moveFolder( folderId, parentId ) {
	
	moveFolderBulk( [ folderId ], parentId )
}

//note(dgmid): move several folders at once (multi-selection drag). Each folder is
//re-parented with its own API call, but the tree refreshes once, when the last one
//finishes — and the ⌘/Ctrl selection is cleared after the move.

function moveFolderBulk( ids, parentId ) {
	
	if( !ids || !ids.length ) return
	
	let folders = store.get( 'folders' ) || [],
		pending = ids.length,
		done = function() {
			
			if( --pending <= 0 ) refreshAll()
		}
	
	for( let folderId of ids ) {
		
		let folder = folders.find( f => f.id === folderId )
		
		if( !folder ) { done(); continue }
		
		let data = '?' + serialize.serialize({
			
			'title': folder.text,
			'parent_folder': parentId
		})
		
		fetch.bookmarksApi( 'renamefolder', folderId, data, done )
	}
	
	clearFolderMultiSel()
}



//note(dgmid): move a bookmark into a folder (replaces its whole folder assignment)

function moveBookmarkToFolder( bookmarkId, folderId ) {
	
	let data = '?record_id=' + bookmarkId + '&folders[]=' + folderId
	
	//note(dgmid): instant local update — the modify call replaces the whole folder
	//assignment, so we can update the single row right away (no re-download).
	fetch.bookmarksApi( 'modify', bookmarkId, data, function() {
		
		let bm = _rawBookmarks.find( b => b.id === bookmarkId )
		
		if( bm ) {
			bm.folders = [ folderId ]
			updateBookmarkRowLocal( bm )
		}
	})
}



//note(dgmid): move several bookmarks at once (multi-selection drag). Each bookmark
//gets its own 'modify' call — it REPLACES the whole folder assignment, which is what
//a drag&drop move means — but the table refreshes once, when the last one finishes.

function moveBookmarksBulk( ids, folderId ) {
	
	if( !ids || !ids.length ) return
	
	let pending = ids.length,
		done = function() {
			
			if( --pending <= 0 ) refreshAll()
		}
	
	for( let bookmarkId of ids ) {
		
		let data = '?record_id=' + bookmarkId + '&folders[]=' + folderId
		
		fetch.bookmarksApi( 'modify', bookmarkId, data, function( response ) {
			
			if( response !== null ) {
				
				let bm = _rawBookmarks.find( b => b.id === bookmarkId )
				
				if( bm ) {
					bm.folders = [ folderId ]
					updateBookmarkRowLocal( bm )
				}
			}
			
			done()
		})
	}
}



//note(dgmid): strip events — click navigates, drag & drop moves

$('#folder-strip').on( 'click', '.folder-card', function() {
	
	//note(dgmid): ignore the click that Chromium may fire right after a drop
	if( _justDragged ) return
	
	selectFolderById( $(this).data( 'id' ) )
})

$('#folder-strip').on( 'dragstart', '.folder-card', function( e ) {
	
	let id = parseInt( $(this).data( 'id' ), 10 )
	
	_dragType 	= 'folder'
	_dragId 	= id
	_dragInvalid = folderList.getDescendants( store.get( 'folders' ) || [], id )
	_dragInvalid.add( id )
	
	e.originalEvent.dataTransfer.setData( 'text/plain', 'folder:' + id )
	e.originalEvent.dataTransfer.effectAllowed = 'move'
	
	$(this).addClass( 'dragging' )
})

$('#folder-strip').on( 'dragend', '.folder-card', function() {
	
	clearDragState()
})

//note(dgmid): sidebar tree rows are drag sources too — dragging a row that belongs
//to a ⌘/Ctrl selection moves the whole selection together.

$('#folderlist').on( 'dragstart', '.filter.folder', function( e ) {
	
	if( _justDragged ) return
	
	let id = parseInt( $(this).data( 'id' ), 10 )
	
	let ids
	if( _multiSel.has( id ) ) {
		
		ids = Array.from( _multiSel )
		
	} else {
		
		clearFolderMultiSel()
		ids = [ id ]
	}
	
	let folders = store.get( 'folders' ) || [],
		invalid = new Set( ids )
	
	for( let x of ids ) {
		
		for( let d of folderList.getDescendants( folders, x ) ) invalid.add( d )
	}
	
	_dragType 	= 'folder'
	_dragId 	= id
	_dragIds 	= ids
	_dragInvalid = invalid
	
	e.originalEvent.dataTransfer.setData( 'text/plain', 'folder:' + ids.join( ',' ) )
	e.originalEvent.dataTransfer.effectAllowed = 'move'
	
	$(this).addClass( 'dragging' )
})

$('#folderlist').on( 'dragend', '.filter.folder', function() {
	
	clearDragState()
})

$('#bookmarks tbody').on( 'dragstart', 'tr', function( e ) {
	
	let row = maintable.bookmarkTable.row( this )
	
	if( !row.data() ) return
	
	let id = row.data()[0]
	
	//note(dgmid): a drag must carry the WHOLE selection, not just the row under the
	//pointer — ⌘/Ctrl and Shift selections live in the DataTable selection state, so
	//read them here and always include the row the drag actually started on
	//(it may not be part of the selection when the grab lands on an unselected row).
	let dragIds = []
	
	try {
		
		let selRows = maintable.bookmarkTable.rows({ selected: true }).data().toArray()
		
		for( let r of selRows ) {
			if( r[0] !== id ) dragIds.push( r[0] )
		}
		
	} catch( e2 ) {
		
		log.warn( 'dragstart: could not read selection - falling back to single-row drag' )
	}
	
	dragIds.unshift( id )
	
	_dragType 	= 'bookmark'
	_dragId 	= id
	_dragIds 	= dragIds
	_dragInvalid = null
	
	e.originalEvent.dataTransfer.setData( 'text/plain', 'bookmark:' + dragIds.join( ',' ) )
	e.originalEvent.dataTransfer.effectAllowed = 'move'
	
	$(this).addClass( 'dragging' )
})

$('#bookmarks tbody').on( 'dragend', 'tr', function() {
	
	clearDragState()
})

$('#folder-strip').on( 'dragover', '.folder-card', function( e ) {
	
	if( _dragType === null ) return
	
	e.preventDefault()
	e.originalEvent.dataTransfer.dropEffect = 'move'
	
	setDragFeedback( $(this), parseInt( $(this).data( 'id' ), 10 ) )
})

$('#folder-strip').on( 'dragleave', '.folder-card', function( e ) {
	
	//note(dgmid): only clear when the pointer leaves the card itself
	if( !$(this).has( e.relatedTarget ).length && e.relatedTarget !== this ) {
		
		$(this).removeClass( 'drag-over invalid' )
	}
})

$('#folder-strip').on( 'drop', '.folder-card', function( e ) {
	
	e.preventDefault()
	e.stopPropagation()
	
	handleFolderDrop( parseInt( $(this).data( 'id' ), 10 ) )
})


//note(dgmid): shared drop-target helpers (strip cards + sidebar tree)

function setDragFeedback( targetEl, targetId ) {
	
	targetEl.removeClass( 'drag-over invalid' )
	
	if( _dragType === 'folder' && _dragInvalid && _dragInvalid.has( targetId ) ) {
		
		targetEl.addClass( 'invalid' )
		
	} else {
		
		targetEl.addClass( 'drag-over' )
	}
}

function handleFolderDrop( targetId ) {
	
	let type 	= _dragType,
		id 		= _dragId,
		invalid = _dragInvalid
	
	clearDragState()
	
	if( type === 'folder' ) {
		
		let ids = ( _dragIds && _dragIds.length ) ? Array.from( _dragIds ) : ( id != null ? [ id ] : [] )
		
		//note(dgmid): nothing moves when the target is one of the dragged folders
		//themselves or a folder inside their subtree (invalid set built on dragstart)
		if( !ids.length || invalid == null || invalid.has( targetId ) ) return
		
		moveFolderBulk( ids, targetId )
		
	} else if( type === 'bookmark' && id != null ) {
		
		//note(dgmid): single-row drags come through _dragIds too (see dragstart above)
		let ids = ( _dragIds && _dragIds.length ) ? Array.from( _dragIds ) : [ id ]
		
		moveBookmarksBulk( ids, targetId )
	}
}


//note(dgmid): sidebar folder tree — also a drop target for bookmarks and folders

$('.folderlist').on( 'dragover', '.filter.folder', function( e ) {
	
	if( _dragType === null ) return
	
	e.preventDefault()
	e.originalEvent.dataTransfer.dropEffect = 'move'
	
	setDragFeedback( $(this), parseInt( $(this).data( 'id' ), 10 ) )
})

$('.folderlist').on( 'dragleave', '.filter.folder', function( e ) {
	
	//note(dgmid): only clear when the pointer leaves the item itself
	if( !$(this).has( e.relatedTarget ).length && e.relatedTarget !== this ) {
		
		$(this).removeClass( 'drag-over invalid' )
	}
})

$('.folderlist').on( 'drop', '.filter.folder', function( e ) {
	
	e.preventDefault()
	e.stopPropagation()
	
	handleFolderDrop( parseInt( $(this).data( 'id' ), 10 ) )
})

function clearDragState() {
	
	_dragType 	= null
	_dragId 	= null
	_dragInvalid = null
	
	_justDragged = true
	setTimeout( () => { _justDragged = false }, 300 )
	
	$('#folder-strip .folder-card').removeClass( 'dragging drag-over invalid' )
	$('.folderlist .filter.folder').removeClass( 'drag-over invalid dragging' )
	$('#bookmarks tbody tr.dragging').removeClass( 'dragging' )
}


//note(dgmid): get list of tags with count

function buildTagList( array, noTag ) {
	
	$('.taglist').html( '' )
	
	let compressed = [],
	copy = array.slice(0)
	
	for (var i = 0; i < array.length; i++) {
	
		var myCount = 0
		
		for (var w = 0; w < copy.length; w++) {
			
			if (array[i] == copy[w]) {
				
				myCount++
				delete copy[w]
			}
		}
		
		if (myCount > 0) {
			
			var a = new Object()
			a.value = array[i]
			a.count = myCount
			compressed.push(a)
		}
	}
	
	
	let results = [],
	untagged = '',
	brokenTag = '',
	count = 1
	
	for ( let tagitem of compressed ) {
		
		if( tagitem.value === noTag ) {
			
			untagged =
			
			`<dd class="margin-top">
				<a href="#" class="filter untagged" data-filter="${escape(tagitem.value)}">
					<span class="filter-icon icon-untagged"></span>
					<span class="filter-name">${entities.encode(tagitem.value)}</span>
					<span class="filter-count">${tagitem.count}</span>
				</a>
			</dd>`
		
		} else if( tagitem.value === 'broken' ) {
			
			var color = generate(tagitem.value)
			
			brokenTag =
			
			`<dd>
				<a href="#" class="filter tagfilter" data-id="${count}" data-filter="${entities.encode(tagitem.value)}">

						<span class="tag" title="${entities.encode(tagitem.value)}" style="background-color: ${color};">${entities.encode(tagitem.value)}</span> <span class="filter-name">${entities.encode(tagitem.value)}</span>

					<span class="filter-count">${tagitem.count}</span></a>
			</dd>`
			
			results.push( { "id": count , "text": tagitem.value } )
			count++
		
		} else {
			
			var color = generate(tagitem.value)
			
			$('#taglist').append(
			
			`<dd>
				<a href="#" class="filter tagfilter" data-id="${count}" data-filter="${entities.encode(tagitem.value)}">

						<span class="tag" title="${entities.encode(tagitem.value)}" style="background-color: ${color};">${entities.encode(tagitem.value)}</span> <span class="filter-name">${entities.encode(tagitem.value)}</span>

					<span class="filter-count">${tagitem.count}</span></a>
			</dd>`
			)
			
			results.push( { "id": count , "text": tagitem.value } )
			count++
		}
	}
	
	
	store.set('tags', results )
	
	
	$('#taglist-extras').append( `${untagged}` )
	
	// Prepend 'broken' to #taglist so it sits right after 'un-tagged' (above #taglist-extras)
	// but with the same padding/styling as regular tags
	if( brokenTag ) {
		$('#taglist').prepend( brokenTag )
	}
	$('#filter-all').append(
		 `<dd>
			<a href="#" class="filter all  selected" data-filter="">
				<span class="filter-icon icon-bookmarks"></span>
				<span class="filter-name">${i18n.t('app:sidebar.filter.all','All Bookmarks')}</span>
				<span class="filter-count">${total}</span>
			</a>
		</dd>` )
	
	$('#sidebar').fadeIn( 400 )
	
	//note(dgmid): rebuilds (refresh / parse) wipe the sidebar DOM — restore the
	//multi-tag highlights and toolbar state from the persistent selection
	updateTagSelectionUI()
	updateTagToolbar()
	
	loader( 'remove' )
}



//note(dgmid): add bookmark

ipcRenderer.on('add-bookmark', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + `/../html/add-bookmark.html?folder=${getCurrentFolder()}&tag=${getCurrentTag()}`, 480, 390, false )
})



//note(dgmid): drag from browser to tray icon

ipcRenderer.on('drop-on-tray', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + `/../html/add-bookmark.html?folder=${getCurrentFolder()}&tag=${getCurrentTag()}&url=${message.url}&title=${message.title}`, 480, 390, false )
})



//note(dgmid): select all bookmarks

ipcRenderer.on('select-all-bookmarks', (event, message) => {
	
	maintable.bookmarkTable.rows({ page: 'current' }).select()
})


//note(dgmid): deselect all bookmarks

ipcRenderer.on('deselect-all-bookmarks', (event, message) => {
	
	maintable.bookmarkTable.rows({ page: 'current' }).deselect()
})


//note(dgmid): delete selected bookmarks (bulk)

ipcRenderer.on('delete-selected-bookmarks', (event, message) => {
	
	let selectedRows = maintable.bookmarkTable.rows({ selected: true }).data().toArray()
	
	if( selectedRows.length === 0 ) {
		
		ipcRenderer.send('show-error-box', {
			title: i18n.t('app:errorbox.title.deletebookmark', 'Delete Bookmark Error'),
			content: i18n.t('app:errorbox.content.deleteselected', 'No bookmarks are selected. Use Ctrl+Click or Shift+Click to select multiple bookmarks, then try again.')
		})
		return
	}
	
	let response = ipcRenderer.sendSync('show-message-box', {
		message: i18n.t('app:dialog.message.deleteselected', 'Are you sure you want to delete {{count}} selected bookmarks?', {count: selectedRows.length}),
		detail: i18n.t('app:dialog.detail.deleteselected', 'This operation is not reversable.'),
		buttons: [
			i18n.t('app:dialog.button.deleteselected', 'Delete {{count}} Bookmarks', {count: selectedRows.length}),
			i18n.t('app:dialog.button.cancel', 'Cancel')
		]
	})
	
	if( response === 0 ) {
		
		let ids = []
		for( let row of selectedRows ) {
			ids.push( row[0] )
		}
		
		// Delete all bookmarks sequentially
		let deleteIndex = 0
		
		function deleteNext() {
			
			if( deleteIndex >= ids.length ) {
				
				//note(dgmid): instant local update — remove the rows and update the sidebar
				let idSet = new Set( ids )
				_rawBookmarks = _rawBookmarks.filter( b => !idSet.has( b.id ) )
				
				for( let id of ids ) {
					removeBookmarkRowLocal( id, false )
				}
				refreshSidebar()
				return
			}
			
			fetch.bookmarksApi('delete', ids[deleteIndex], '', function() {
				
				deleteIndex++
				deleteNext()
			})
		}
		
		deleteNext()
	}
})


//note(dgmid): delete bookmark

ipcRenderer.on('delete-bookmark', (event, message) => {
	
	if( message == 'delete-bookmark' ) {
		
		let row = maintable.bookmarkTable.row('.selected').data()
		
		if( typeof row === 'undefined' ) {
			
			deleteBookmark( 'delete-bookmark' )
		
		} else {
			
			let bookmark = [row[0], entities.decode(row[2])]
			deleteBookmark( bookmark )
		}
	
	} else {
	
		deleteBookmark( message )
	}

})



//note(dgmid): delete bookmarks from info panel

$('body').on('click', '.info-delete', function(e) {
	
	let id = $( this ).data( 'id' )
	
	fetch.bookmarksApi( 'single', id, '', function( message ) {
		
		let obj 		= JSON.parse( message ),
			bookmark 	= []
		
		bookmark.push( obj['item']['id'] )
		bookmark.push( obj['item']['title'] )
		
		deleteBookmark( bookmark )
	})
})



//note(dgmid): delete bookmark

function deleteBookmark( bookmark ) {
	
	if( bookmark !== 'delete-bookmark' ) {
		
		let response = ipcRenderer.sendSync('show-message-box', {	
								message: i18n.t('app:dialog.message.deletebookmark', 'Are you sure you want to delete the bookmark {{- bookmark}}?', {bookmark: bookmark[1]}),
								detail: i18n.t('app:dialog.detail.deletebookmark', 'This operation is not reversable.'),
								buttons: [i18n.t('app:dialog.button.deletebookmark', 'Delete Bookmark'), i18n.t('app:dialog.button.cancel', 'Cancel')]
							})
			
		if( response === 0 ) {
			
			fetch.bookmarksApi('delete', bookmark[0], '', function() {
				
				//note(dgmid): instant local update — remove the row and update the sidebar
				_rawBookmarks = _rawBookmarks.filter( b => b.id !== bookmark[0] )
				removeBookmarkRowLocal( bookmark[0] )
			})
		}
	
	} else {
	
		ipcRenderer.send('show-error-box', { title: i18n.t('app:errorbox.title.deletebookmark', 'Delete Bookmark Error'), content: i18n.t('app:errorbox.content.deletebookmark', 'A bookmark must be selected in order to delete it') })
	}
}



//note(dgmid): edit bookmark

ipcRenderer.on('edit-bookmark', (event, message) => {
	
	let bookmark = false
	
	if( message == 'edit-bookmark' ) {
		
		bookmark = maintable.bookmarkTable.row('.selected').data()
		
	} else {
		
		bookmark = message
	}
	
	
	if( bookmark ) {
		
		modalWindow.openModal( 'file://' + __dirname + '/../html/edit-bookmark.html?id=' + bookmark[0], 480, 390, false )
		
	} else {
		
		ipcRenderer.send('show-error-box', { title: i18n.t('app:errorbox.title.editbookmark', 'Edit Bookmark Error'), content: i18n.t('app:errorbox.content.editbookmark', 'A bookmark must be selected in order to edit it') })
	}
})



//note(dgmid): edit bookmarks from info panel

$('body').on('click', '.info-edit', function(e) {
	
	let id = $( this ).data( 'id' )
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/edit-bookmark.html?id=' + id, 480, 390, false )
})



//note(dgmid): edit tag

ipcRenderer.on('edit-tag', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/edit-tag.html?tag=' + message, 480, 180, false )
})



//note(dgmid): delete tag

ipcRenderer.on('delete-tag', (event, message) => {
	
	let tags 	= store.get( 'tags' ),
		tag 	= tags.find(x => x.id === message).text
	
	let response = ipcRenderer.sendSync('show-message-box', {
								message: i18n.t('app:dialog.message.deletetag', 'Are you sure you want to delete the tag {{- tag}}?', {tag: tag}),
								detail: i18n.t('app:dialog.detail.deletetag', 'This operation is not reversable.'),
								buttons: [i18n.t('app:dialog.button.deletetag', 'Delete Tag'), i18n.t('app:dialog.button.cancel', 'Cancel')]
							})
	
	if( response === 0 ) {
		
		fetch.bookmarksApi( 'deletetag', '', encodeURIComponent(tag), function() {
			
			//note(dgmid): instant local update — strip the deleted tag from every bookmark
			for( let bm of _rawBookmarks ) {
				
				if( bm.tags && bm.tags.includes( tag ) ) {
					
					bm.tags = bm.tags.filter( t => t !== tag )
					updateBookmarkRowLocal( bm, false )
				}
			}
			refreshSidebar()
		})
	}
})



///note(dgmid): create new folder

ipcRenderer.on('new-folder', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + `/../html/add-folder.html?folder=${getCurrentFolder()}`, 480, 212, false )
})


//note(dgmid): edit folder (rename / move)

ipcRenderer.on('edit-folder', (event, message) => {
	
	let id 		= message[0],
		name 	= unescape( message[1] )
	
	modalWindow.openModal( 'file://' + __dirname + `/../html/edit-folder.html?id=${id}&name=${encodeURIComponent(name)}`, 480, 212, false )
})


//note(dgmid): add to and delete from folder

ipcRenderer.on('move-bookmark', (event, message) => {
	
	if( message.method === 'deletefromfolder' && message.count < 2 ) {
		
		let response = ipcRenderer.sendSync('show-message-box', {
			message: i18n.t('app:dialog.message.deletefromfolder', 'Are you sure you want to delete the current bookmark from this folder?'),
			detail: i18n.t('app:dialog.detail.deletefromfolder', 'Deleting the current bookmark from this folder will also delete the bookmark.'),
			buttons: [i18n.t('app:dialog.button.deletefromfolder', 'Delete Bookmark'), i18n.t('app:dialog.button.cancel', 'Cancel')]
		})
		
		if( response === 0 ) {
			
			moveBookmark( message.method, message.folder_id, message.bookmark_id )	
		}
	
	} else {
		
		moveBookmark( message.method, message.folder_id, message.bookmark_id )
	}
	
	function moveBookmark( method, folder_id, bookmark_id ) {
	
		fetch.bookmarksApi( message.method, message.folder_id, `/bookmarks/${message.bookmark_id}`, function() {
			
			//note(dgmid): deletefromfolder on the bookmark's last membership deletes the
			//bookmark entirely — drop its row locally.
			
			if( method === 'deletefromfolder' && message.count < 2 ) {
				
				_rawBookmarks = _rawBookmarks.filter( b => b.id !== bookmark_id )
				removeBookmarkRowLocal( bookmark_id )
				
				return
			}
			
			//note(dgmid): addtofolder / deletefromfolder adjust folder membership in a
			//way that's easiest to trust from the server — fetch just this one bookmark
			//(a single lightweight request) and update its row locally.
			
			fetch.bookmarksApi( 'single', bookmark_id, '', function( message ) {
				
				if( !message ) {
					refreshAll()
					return
				}
				
				try {
					
					let doc 		= JSON.parse( message ),
						item 	= doc['item']
					
					let bm = _rawBookmarks.find( b => b.id === bookmark_id )
					
					if( bm ) {
						
						bm.folders = item.folders
						bm.tags 	= item.tags
						
						updateBookmarkRowLocal( bm )
						
					} else {
						
						refreshAll()
					}
					
				} catch( e ) {
					
					refreshAll()
				}
			})
		})
	}
})


//note(dgmid): delete folder

ipcRenderer.on('delete-folder', (event, message) => {
	
	let id 		= message[0],
		title 	= message[1]
	
	let response = ipcRenderer.sendSync('show-message-box', {
								message: i18n.t('app:dialog.message.deletefolder', 'Are you sure you want to delete the folder {{- folder}}?', {folder: unescape(title)}),
								detail: i18n.t('app:dialog.detail.deletefolder', 'Deleting this folder will also delete any bookmarks it contains'),
								buttons: [i18n.t('app:dialog.button.deletefolder', 'Delete Folder'), i18n.t('app:dialog.button.cancel', 'Cancel')]
							})
	
	if( response === 0 ) {
		
		fetch.bookmarksApi( 'deletefolder', id, '', function() {
			
			//note(dgmid): structural change (cascade deletes) — background reconciliation
			refreshAll()
		})
	}
})



//note(dgmid): get info from context menu

ipcRenderer.on('info-bookmark', (event, message) => {
	
	toggleInfoPanel( $(`#row_${message}`) )
})



//note(dgmid): toggle info

function toggleInfoPanel( tr ) {
	
	let row = maintable.bookmarkTable.row( tr )
	
	if ( row.child.isShown() ) {
		
		row.child.hide()
		tr.removeClass('shown')
	
	} else {
		
		row.child( maintable.detailsTable(row.data()) ).show()
		tr.addClass('shown')
	}
} 



//note(dgmid): toggle info panels from context menu

ipcRenderer.on('toggle-info-panels', (event, message) => {
	
	maintable.bookmarkTable.rows( { filter : 'applied'} ).every(function() {
	
		if(  message === 'open' ) {
			
			this.child( maintable.detailsTable(this.data()) ).show()
			$(this.node()).addClass('shown')
		
		} else {
			
			this.child.hide()
			$(this.node()).removeClass('shown')
		}
	})
})



//note(dgmid): get current folder / get current tag

function getCurrentFolder() {
	
	let id = $('.filter.folder.selected').data( 'id' )
	if( !id ) id = -1
	return id
}



function getCurrentTag() {
	
	//note(dgmid): with multi-tag selection, prefill with the FIRST selected tag
	let first = $( '#taglist .filter.selected' ).first()
	let id = first.data( 'id' )
	if( !id ) id = ''
	return id
}



//note(dgmid): columns menu

ipcRenderer.on('toggle-column', (event, message) => {
	
	let column 	= maintable.bookmarkTable.column( message.id ),
		state 	= (message.state == false) ? true : false
		
	column.visible( state ).draw()
	$(`#${message.name}`).prop('checked', state)
	store.set( `tableColumns.${message.name}`, state )
})


//note(dgmid): log in modal

ipcRenderer.on('open-login', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/login.html', 560, 260, false )
})



//note(dgmid): refresh bookmarks

ipcRenderer.on('refresh-bookmarks', (event, message) => {
	
	let server 		= store.get( 'loginCredentials.server' ),
		username 	= store.get( 'loginCredentials.username' ),
		password 	= store.get( 'loginCredentials.password' )
	
	if( server && username && password ) {
		
		//note(dgmid): after the modals (edit bookmark / auto-tag) send their result
		//back through IPC, apply it locally here instead of re-downloading all
		//bookmarks. Anything else (structural ops) falls through to a background refresh.
		
		if( message && message.action === 'edit-bookmark' && message.data && message.data.id != null ) {
			
			let pendingEdit = message.data
			
			let bm = _rawBookmarks.find( b => b.id === pendingEdit.id )
			
			if( bm ) {
				
				bm.url 			= pendingEdit.url
				bm.title 		= pendingEdit.title
				bm.description 	= pendingEdit.description
				bm.tags 		= pendingEdit.tags
				bm.folders 		= pendingEdit.folders
				
				//note(dgmid): the modal sends back the server-assigned lastmodified
				//so the Modified column refreshes instantly after an edit
				if( pendingEdit.lastmodified ) bm.lastmodified = pendingEdit.lastmodified
				
				updateBookmarkRowLocal( bm )
				
			} else {
				
				//note(dgmid): bookmark not in the local mirror — full background refresh
				refreshAll()
			}
			
			return
		}
		
		if( message && message.action === 'tag-updates' && message.data && message.data.length ) {
			
			for( let t of message.data ) {
				
				let bm = _rawBookmarks.find( b => b.id === t.id )
				
				if( bm ) {
					bm.tags = t.tags
					updateBookmarkRowLocal( bm, false )
				}
			}
			refreshSidebar()
			
			return
		}
		
		//note(dgmid): non-blocking background refresh for everything else.
		//Reset search/filters but keep the current rows visible while the new
		//data downloads — parseBookmarks swaps them in a single batched pass.
		maintable.bookmarkTable.search('').columns().search('').draw()
		refreshAll()
	}
})



//note(dgmid): import bookmarks from file

ipcRenderer.on('import-bookmarks', (event, message) => {
	
	const imp = require( './import.min' )
	imp.importBookmarks()
})


//note(dgmid): refresh after import completes

ipcRenderer.on('import-complete', (event, message) => {
	
	// Refresh bookmarks to show imported items — background, non-blocking.
	// Reset search/filters but keep current rows visible while data downloads.
	maintable.bookmarkTable.search('').columns().search('').draw()
	refreshAll()
})


//note(dgmid): export all bookmarks

ipcRenderer.on('export-bookmarks', (event, message) => {
	
	let exportPath	= store.get('exportPath')
	exp.exportBookmarks( exportPath )
})


//note(dgmid): export all bookmarks sorted A→Z — folders and bookmarks ordered by
//name inside every folder (the file order is the only order that gets persisted)

ipcRenderer.on('export-bookmarks-az', (event, message) => {
	
	exp.exportBookmarks( store.get('exportPath'), true )
})



//note(dgmid): check broken links — passes the current scope (selected bookmarks, or the
//current folder) via store so the modal can check exactly that, mirroring the auto-tag
//modal. If bookmarks are selected it acts on those (selection mode); otherwise it falls
//back to the current folder's bookmarks with an optional "include subfolders" scope
//(folder mode); when neither applies it checks the whole catalogue (all mode).

ipcRenderer.on('check-broken-links', (event, message) => {
	
	// Save selected bookmarks to a temp store key for the modal to read
	// (the modal runs in a separate BrowserWindow and can't access our DataTable)
	try {
		
		let selectedRows = maintable.bookmarkTable.rows({ selected: true }).data().toArray()
		
		let selection = selectedRows.map( r => ({
			id: r[0],
			title: (r[2] || '').toString(),
			url: (r[4] || '').toString()
		}))
		
		store.set( '_brokenLinksSelection', selection )
		
	} catch( e ) {
		
		log.error( 'check-broken: failed to read selection: ' + e.message )
		store.set( '_brokenLinksSelection', [] )
	}
	
	//note(dgmid): folder-mode context — the current folder. Only built when NO bookmarks
	//are selected (selection mode doesn't need it). folderId -1 (Home / All) means the
	//whole catalogue, which the modal treats as its "all" scope.
	if( ( store.get( '_brokenLinksSelection' ) || [] ).length === 0 ) {
		
		try {
			
			let folderId 	= getCurrentFolder(),
				folderName 	= 'Home'
			
			if( folderId && folderId !== -1 ) {
				
				let folders = store.get( 'folders' ) || [],
					f 		= folders.find( x => x.id === folderId )
				
				if( f ) folderName = f.text
			}
			
			store.set( '_brokenLinksContext', { folderId: folderId, folderName: folderName } )
			
		} catch( e ) {
			
			log.error( 'check-broken: failed to read folder context: ' + e.message )
			store.set( '_brokenLinksContext', { folderId: -1, folderName: 'Home' } )
		}
	}
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/check-broken-links.html', 480, 480, false )
})



//note(dgmid): open AI auto-tag configuration

ipcRenderer.on('open-ai-config', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/ai-config.html', 480, 580, false )
})



//note(dgmid): auto-tag bookmarks with AI — passes selected data via store (bridge between windows).
//The modal supports TWO scopes: if bookmarks are selected it acts on exactly those
//(selection mode); otherwise it falls back to the current folder's bookmarks, with an
//optional "include subfolders" scope (folder mode), mirroring the auto-organize modal.

ipcRenderer.on('auto-tag-bookmarks', (event, message) => {
	
	// Save selected bookmarks to a temp store key for the modal to read
	// (the modal runs in a separate BrowserWindow and can't access our DataTable)
	try {
		let selectedRows = maintable.bookmarkTable.rows({ selected: true }).data().toArray()
		
		let selection = selectedRows.map( r => ({
			id: r[0],
			title: (r[2] || '').toString(),
			url: (r[4] || '').toString()
		}))
		
		store.set( '_autoTagSelection', selection )
		
	} catch( e ) {
		
		log.error( 'auto-tag: failed to read selection: ' + e.message )
		store.set( '_autoTagSelection', [] )
	}
	
	//note(dgmid): folder-mode context — the current folder + EVERY bookmark with its
	//folder assignments, so the modal can filter direct vs. recursive (include subfolders)
	//on its own, exactly like the auto-organize modal. Only built when NO bookmarks are
	//selected (selection mode doesn't need it — skips a synchronous disk write of the
	//whole catalogue).
	if( ( store.get( '_autoTagSelection' ) || [] ).length === 0 ) {
		
		let folderId 	= getCurrentFolder(),
			folderName 	= 'Home'
		
		if( folderId !== -1 ) {
			
			let folders = store.get( 'folders' ) || [],
				folder 	= folders.find( x => x.id === folderId )
			
			if( folder ) folderName = folder.text
		}
		
		try {
			
			let rows = maintable.bookmarkTable.rows().data().toArray()
			
			let allBookmarks = rows.map( r => ({
				id: r[0],
				title: (r[2] || '').toString(),
				url: (r[4] || '').toString(),
				folders: String(r[9] || '').split(',').map( x => parseInt( x, 10 ) ).filter( n => Number.isInteger( n ) )
			}))
			
			store.set( '_autoTagContext', {
				folderId: folderId,
				folderName: folderName,
				bookmarks: allBookmarks
			})
			
		} catch( e ) {
			
			log.error( 'auto-tag: failed to read folder context: ' + e.message )
			store.set( '_autoTagContext', { folderId: -1, folderName: 'Home', bookmarks: [] } )
		}
	}
	
	//note(dgmid): the user's existing tag vocabulary (with counts and example titles)
	//so the modal's "consider existing tags" option has something to feed the AI.
	//Built from the local mirror — no extra server round-trip.
	try {
		
		let tagMap = new Map()
		
		for( let bm of _rawBookmarks ) {
			
			let tags = Array.isArray( bm.tags ) ? bm.tags : []
			
			for( let t of tags ) {
				
				let tag = String( t ).trim().toLowerCase()
				if( !tag ) continue
				
				if( !tagMap.has( tag ) ) tagMap.set( tag, { tag: tag, count: 0, examples: [] } )
				
				let entry = tagMap.get( tag )
				entry.count++
				if( entry.examples.length < 3 && bm.title ) entry.examples.push( String( bm.title ).substring( 0, 80 ) )
			}
		}
		
		let vocab = [ ...tagMap.values() ].sort( (a, b) => b.count - a.count ).slice( 0, 60 )
		
		store.set( '_autoTagVocabulary', vocab )
		
		//note: tags of bookmarks whose tags are pinned — always offered to the AI as
		//preferred vocabulary, even when "consider existing tags" is off. Their own
		//tags are never changed by Auto-Tag.
		let pinnedIds = new Set( pins.pinnedTagBookmarkIds() ),
			pinnedTagMap = new Map()
		
		for( let bm of _rawBookmarks ) {
			
			if( !pinnedIds.has( Number( bm.id ) ) ) continue
			
			let tags = Array.isArray( bm.tags ) ? bm.tags : []
			
			for( let t of tags ) {
				
				let tag = String( t ).trim().toLowerCase()
				if( !tag ) continue
				
				if( !pinnedTagMap.has( tag ) ) pinnedTagMap.set( tag, { tag: tag, count: 0, examples: [] } )
				
				let entry = pinnedTagMap.get( tag )
				entry.count++
				if( entry.examples.length < 3 && bm.title ) entry.examples.push( String( bm.title ).substring( 0, 80 ) )
			}
		}
		
		store.set( '_autoTagPinnedVocabulary', [ ...pinnedTagMap.values() ].sort( (a, b) => b.count - a.count ).slice( 0, 60 ) )
		
	} catch( e ) {
		
		log.error( 'auto-tag: failed to collect vocabulary: ' + e.message )
		store.set( '_autoTagVocabulary', [] )
		store.set( '_autoTagPinnedVocabulary', [] )
	}
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/auto-tag.html', 480, 560, false )
})



//note(dgmid): repair corrupted bookmark titles — passes the selected rows AND the full
//bookmark list so the modal can offer both scopes (selected only, or every bookmark
//with a corrupted title). The modal runs in a separate window and can't read the table.

ipcRenderer.on('repair-titles-bookmarks', (event, message) => {
	
	try {
		
		let selectedRows = maintable.bookmarkTable.rows({ selected: true }).data().toArray()
		
		store.set( '_repairTitlesSelection', selectedRows.map( r => ({
			id: r[0],
			title: (r[2] || '').toString(),
			description: (r[3] || '').toString(),
			url: (r[4] || '').toString()
		})))
		
		store.set( '_repairTitlesAll', _rawBookmarks.map( b => ({
			id: b.id,
			title: b.title || '',
			description: b.description || '',
			url: b.url || ''
		})))
		
	} catch( e ) {
		
		log.error( 'repair-titles: failed to read bookmarks: ' + e.message )
		store.set( '_repairTitlesSelection', [] )
		store.set( '_repairTitlesAll', [] )
	}
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/repair-titles.html', 480, 540, false )
})



//note(dgmid): auto-organize bookmarks with AI — passes the current folder context via store
//              (the modal runs in a separate BrowserWindow and can't access our DataTable)

ipcRenderer.on('auto-organize-bookmarks', (event, message) => {
	
	let folderId 	= getCurrentFolder(),
		folderName 	= 'Home'
	
	if( folderId !== -1 ) {
		
		let folders = store.get( 'folders' ) || [],
			folder 	= folders.find( x => x.id === folderId )
		
		if( folder ) folderName = folder.text
	}
	
	//note(dgmid): pass ALL bookmarks with their folder assignments — the modal filters
	//direct vs. recursive (include subfolders) using a checkbox there, since it runs in
	//a separate window and can't read the DataTable.
	try {
		
		let rows = maintable.bookmarkTable.rows().data().toArray()
		
		let selection = rows.map( r => ({
			id: r[0],
			title: (r[2] || '').toString(),
			url: (r[4] || '').toString(),
			folders: String(r[9] || '').split(',').map( x => parseInt( x, 10 ) ).filter( n => Number.isInteger( n ) )
		}))
		
		store.set( '_autoOrganizeContext', {
			folderId: folderId,
			folderName: folderName,
			bookmarks: selection
		})
		
	} catch( e ) {
		
		log.error( 'auto-organize: failed to read context: ' + e.message )
		store.set( '_autoOrganizeContext', { folderId: -1, folderName: 'Home', bookmarks: [] } )
	}
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/auto-organize.html', 560, 560, false )
})



//note(dgmid): clean up empty folders without touching the AI — opens its own dedicated
//              window, which runs the shared cleanup-empty module (scan → confirm → delete)

ipcRenderer.on('clean-empty-folders', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/cleanup-empty.html', 420, 300, false )
})



//note(dgmid): pull the links out of a pasted text and file them into a folder — its
//              own window, no AI involved (the extraction rules live in link-extract)

ipcRenderer.on('import-links', (event, message) => {
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/import-links.html', 620, 660, false )
})



//note(dgmid): learn folder structure with AI — analyzes how the current folder's
//subfolders are organized and saves the deduced criterion as a reusable profile

ipcRenderer.on('learn-folder-structure', (event, message) => {
	
	let folderId 	= getCurrentFolder(),
		folderName 	= 'Home',
		folders 	= store.get( 'folders' ) || []
	
	if( folderId !== -1 ) {
		
		let folder 	= folders.find( x => x.id === folderId )
		
		if( folder ) folderName = folder.text
	}
	
	let children 	= getFolderChildren( folders, folderId )
	
	//note(dgmid): per-folder stats (count + sample titles) from the DataTable — col 2 = title, col 9 = folders
	let stats = new Map()
	
	try {
		
		maintable.bookmarkTable.rows().every(function() {
			
			let title 		= entities.decode( String( this.data()[2] || '' ).replace( /<[^>]*>/g, '' ) ).trim(),
				folderStr 	= this.data()[9]
			
			if( !folderStr ) return
			
			for( let idStr of String( folderStr ).split( ',' ) ) {
				
				let fid = parseInt( idStr, 10 )
				if( !Number.isInteger( fid ) ) continue
				
				if( !stats.has( fid ) ) stats.set( fid, { count: 0, samples: [] } )
				
				let entry = stats.get( fid )
				entry.count++
				if( entry.samples.length < 5 && title ) entry.samples.push( title )
			}
		})
		
	} catch( e ) {
		
		log.error( 'learn-structure: failed to read table: ' + e.message )
	}
	
	//note(dgmid): collect the user's tag vocabulary from the folder's bookmarks
	let tagMap = new Map()
	
	try {
		
		let rawData = bookmarks.get( 'data' ) || []
		
		for( let bm of rawData ) {
			
			let bmFolders = Array.isArray( bm.folders ) ? bm.folders : []
			if( !bmFolders.includes( folderId ) ) continue
			
			let tags = Array.isArray( bm.tags ) ? bm.tags : []
			
			for( let t of tags ) {
				
				let tag = String( t ).trim().toLowerCase()
				if( !tag ) continue
				
				if( !tagMap.has( tag ) ) tagMap.set( tag, { count: 0, examples: [] } )
				
				let entry = tagMap.get( tag )
				entry.count++
				if( entry.examples.length < 3 && bm.title ) entry.examples.push( String( bm.title ).substring( 0, 80 ) )
			}
		}
		
	} catch( e ) {
		
		log.error( 'learn-structure: failed to read raw bookmarks: ' + e.message )
	}
	
	let tagExamples = [ ...tagMap.entries() ]
		.sort( (a, b) => b[1].count - a[1].count )
		.slice( 0, 20 )
		.map( ([ tag, v ]) => ({ tag, count: v.count, examples: v.examples }) )
	
	let childList = children.map( c => {
		
		let s = stats.get( c.id ) || { count: 0, samples: [] }
		
		return { name: c.text, count: s.count, samples: s.samples }
	})
	
	store.set( '_learnStructureContext', {
		folderId: folderId,
		folderName: folderName,
		children: childList,
		tagExamples: tagExamples
	})
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/learn-structure.html', 480, 540, false )
})



ipcRenderer.on('load-tray-menu', (event, message) => {
	
	ipcRenderer.send( 'tray-menu', '' )
})




//note(dgmid): search

ipcRenderer.on('find', (event, message) => {
	
	$('#search').focus()
})



//note(dgmid): window state

ipcRenderer.on('state', (event, message) => {
	
	if( message === 'blur' ) {
		
		$('body').addClass( 'blurred' )
		
	} else {
		
		$('body').removeClass( 'blurred' )
	}
})



//note(dgmid): info panel width

function setPanelWidth() {
	
	if( $('td[colspan]') ) {
	
		let cols = maintable.bookmarkTable.columns().visible().toArray()
		let count = cols.filter(Boolean).length
		$('td[colspan]').attr( 'colspan', count )
	}
}



//note(dgmid): set column checkboxes

function setColControls() {
	
	let cols = store.get('tableColumns')
	
	for (let col in cols) {
		
		$(`#${col}`).prop('checked', cols[col])
		
	}
	
	// Default favicon to checked if not stored
	if( $('#favicon').length && cols.favicon === undefined ) {
		$('#favicon').prop('checked', true)
	}
}



//note(dgmid): htmlentities

function htmlEntities( str ) {
	
	return 	String(str)
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
}



//note(dgmid): open info panel link in default browser
	
$('body').on('click', '.details-panel a', function(event) {
	
	event.preventDefault()
	
	let link = $(this).attr( 'href' )
	shell.openExternal(link)
})



//note(dgmid): open update link in default browser

$('body').on('click', '#update', (event) => {
	
	event.preventDefault()
	
	let link = $('#update').attr( 'data-url' )
	
	shell.openExternal(link)
})



//note(dgmid): search

$('#search').bind( 'keyup', function() {
	
	let str = $(this).val(),
		state = ( str.length > 0 ) ? $('#clear').show() : $('#clear').hide()
})


$('#clear').click(function() {
	
	//note(dgmid): only the text search lives here — the multi-tag filter is a
	//DataTable search plugin driven by the AND/OR toolbar, so leave it untouched
	$(this).hide()
	$('#search').val('')
	maintable.bookmarkTable.search( '' ).columns.adjust().responsive.recalc().draw()
})



//note(dgmid): folder tree search — this one filters folders, not bookmarks, and it
//never touches the table. Esc clears the box, as does its own clear button.

$('#folder-search').on( 'input', function() {
	
	applyFolderFilter()
})


$('#folder-search').on( 'keydown', function( e ) {
	
	if( e.key === 'Escape' ) {
		
		$(this).val('')
		applyFolderFilter()
	}
})


$('#folder-search-clear').on( 'click', function() {
	
	$('#folder-search').val('').trigger( 'input' ).focus()
})


window.onkeydown = function(e) {
  if (e.keyCode == 32 && e.target == document.body) {
    e.preventDefault()
  }
};



//note(dgmid): loader

function loader( string  ) {
	
	if( string === 'add'  ) {
		
		$('main #loader').remove()
		$('main').append('<div id="loader"></div>')
	
	} else {
		
		$('#loader').fadeOut(400, function() { $(this).remove() } )
	}
}



// ============================================================
// CREDENTIALS CHECK - runs at MODULE LEVEL (no $(document).ready)
// ============================================================
if( !server || !username || !password ) {
	
	modalWindow.openModal( 'file://' + __dirname + '/../html/login.html', 560, 260, false )

} else {
	
	loadBookmarks()
}



$(document).ready(function() {
	
	//note(dgmid): set lang
	
	$('html').attr('lang', i18n.language)
	
	//note(dgmid): translate html strings
	
	$('.new-folder-name').html( i18n.t('app:button.newfolder', 'New Folder…') )
	$('#folder-home .filter-name').html( i18n.t('app:button.home', 'Home') )
	$('#sidebar-folders .list-title').html( i18n.t('app:sidebar.title.folders', 'Folders') )
	$('#sidebar-tags .list-title').html( i18n.t('app:sidebar.title.tags', 'Tags') )
	
	//note(dgmid): multi-tag AND/OR toolbar
	$('#tag-mode-and').html( i18n.t('app:tagtoolbar.and', 'AND') )
	$('#tag-mode-or').html( i18n.t('app:tagtoolbar.or', 'OR') )
	$('#tag-clear').html( i18n.t('app:tagtoolbar.clear', 'Clear tags') )
	$('#column-list dt').html( i18n.t('app:sidebar.title.columns', 'Columns') )
	$('#description span').html( i18n.t('app:sidebar.filter.description', 'Description') )
	$('#column-list label span').localize()
	$('#add-bookmark span').html( i18n.t('app:button.new', 'Add New Bookmark') )
	$('#search').attr('placeholder', i18n.t('app:sidebar.search', 'Search'))
	$('#folder-search').attr('placeholder', i18n.t('app:sidebar.searchfolders', 'Search folders'))
	
	//note(dgmid): degraded-mode retry button — clear the flag and re-sync from the server
	$('#degraded-retry').html( i18n.t('app:degraded.retry', 'Retry connection') )
	$('#degraded-export').html( i18n.t('app:degraded.export', 'Export copy…') )
	
	$('#degraded-retry').click( function() {
		
		store.set( '_serverDegraded', false )
		hideDegradedBanner()
		
		//note(dgmid): no credentials saved — the user must log in again
		let server = store.get( 'loginCredentials.server' ),
			username = store.get( 'loginCredentials.username' ),
			password = store.get( 'loginCredentials.password' )
		
		if( !server || !username || !password ) {
			
			modalWindow.openModal( 'file://' + __dirname + '/../html/login.html', 560, 260, false )
			return
		}
		
		loadBookmarks()
	})
	
	//note(dgmid): export a backup from the banner — export.js reads the LOCAL mirror
	//(bookmarks.json), so this works even while offline / in degraded mode
	$('#degraded-export').click( function() {
		
		//note(dgmid): don't silently export an empty file when there is no mirror yet
		let cached = bookmarks.get( 'data' )
		
		if( !Array.isArray( cached ) || cached.length === 0 ) {
			
			ipcRenderer.send( 'show-error-box', { title: i18n.t('app:degraded.title', 'Offline mode'), content: i18n.t('app:degraded.noexport', 'There is no local copy to export yet. Connect to the server once to create one.') })
			return
		}
		
		let dir 		= store.get( 'exportPath' ),
			name 		= 'nextcloud-bookmarks-backup-' + new Date().toISOString().slice(0,10) + '.html'
		
		let defaultPath
		
		if( dir ) {
			
			defaultPath = path.join( path.dirname( dir ), name )
			
		} else {
			
			//note(dgmid): first export — default to the user's Downloads folder
			const os = require( 'os' )
			defaultPath = path.join( os.homedir(), 'Downloads', name )
		}
		
		exp.exportBookmarks( defaultPath )
	})
	
	//note(dgmid): card grid view — restore the persisted view mode (list ⇄ cards)
	applyViewMode()
	
	//note(dgmid): restore the persisted “Sort Bookmarks A–Z” table order
	applyBookmarkSortPref()
	
	//note(dgmid): click tag list item to filter table
	
	$('.taglist, .folderlist').on('click', '.filter', function(e) {
		
		//note(dgmid): ignore the click Chromium may fire right after a drop
		if( _justDragged ) return
		
		//note(dgmid): prevent default anchor navigation — Shift+click would otherwise
		//make Chromium open the page in a new (broken, empty) window
		e.preventDefault()
		
		//note(dgmid): ⌘/Ctrl-click toggles a folder in the multi-selection without
		//navigating — lets you pick several folders and drag them together
		if( $(this).hasClass('folder') && !$(this).hasClass('folder-home') && ( e.metaKey || e.ctrlKey ) ) {
			
			toggleFolderMultiSel( parseInt( $(this).data('id'), 10 ), $(this) )
			return
		}
		
		//note(dgmid): any plain click clears the multi-selection first
		clearFolderMultiSel()
		
		let col = $(this).hasClass('folder') ? 9 : 11
		
		$('#toggle-info-panel').removeClass('opened')
		
		let data = $(this).data('filter')
		
		if( $(this).hasClass('all') ) {
			
			$('.filter').removeClass('selected')
			$(this).addClass('selected')
			
			$('#clear').hide()
			$('#search').val('')
			
			//note(dgmid): going back to All Bookmarks also clears the multi-tag selection
			_selectedTags = []
			updateTagSelectionUI()
			updateTagToolbar()
			
			maintable.bookmarkTable.search('').columns().search('').columns.adjust().responsive.recalc().draw()
			
			buildFolderStrip()
			
		} else {
			
			if(col == 9) {
				
				$('.filter.folder, .filter.all').removeClass('selected')
				$(this).addClass('selected')
				
				maintable.bookmarkTable.columns(col).search('(^|,)'+data+'(,|$)',true,false).columns.adjust().responsive.recalc().draw()
				
				buildFolderStrip()
				
			} else {
				
				//note(dgmid): multi-tag selection — toggle this tag in the set (AND/OR)
				toggleTagSelection( this )
				
			}
		}
	})
	
	
	$('#taglist').on('mousedown', '.filter', function(e) {
		
		if(e.which == 3) {
			
			let id 		= $(this).data('id'),
				data 	= $(this).data('filter')
			
			ipcRenderer.send('show-tags-menu', [id, data] )
		}
	})
	
	
	$('#folderlist').on('mousedown', '.filter', function(e) {
		
		if(e.which == 3) {
			
			let id 		= $(this).data('id'),
				data 	= $(this).data('name')
			
			ipcRenderer.send('show-folders-menu', [id, data] )
		}
	})
	
	
	//note(dgmid): toggle col visibility (favicon handled separately since it's not a DataTable column)
	
	$('.col-toggle').on( 'click', function () {
		
		let colVal 	= $(this).attr('data-column'),
			id 		= $(this).prop( 'id' )
		
		$('#toggle-info-panel').removeClass( 'opened' )
		
		if( colVal === 'favicon' ) {
			
			// Show/hide favicon images
			if( $(this).prop('checked') === true ) {
				$('.favicon-icon').show()
			} else {
				$('.favicon-icon').hide()
			}
			store.set( `tableColumns.${id}`, $(this).prop('checked') )
			
		} else {
			
			let column = maintable.bookmarkTable.column( colVal )
			
			if( $(this).prop('checked') === true ) {
				
				column.visible( true ).columns.adjust().responsive.recalc().draw()
				store.set( `tableColumns.${id}`, true )
			
			} else {
				
				column.visible( false ).columns.adjust().responsive.recalc().draw()
				store.set( `tableColumns.${id}`, false )
			}
			
			setPanelWidth()
		}
	})
	
	
	//note(dgmid): add bookmark
	
	$( '#add-bookmark' ).click( function() {
		
		modalWindow.openModal( 'file://' + __dirname + `/../html/add-bookmark.html?folder=${getCurrentFolder()}&tag=${getCurrentTag()}`, 480, 390, false )
	})
	
	
	//note(dgmid): new folder
	
	$( '#new-folder' ).click( function() {
		
		modalWindow.openModal( 'file://' + __dirname + `/../html/add-folder.html?folder=${getCurrentFolder()}`, 480, 212, false )	
	})
	
	
	//note(dgmid): show bookmark context menu — includes selected count for multi-select awareness
	
	$('body #bookmarks tbody').on('mouseup', 'tr', function(event) {
		
		if( event.which === 3 ) {
			
			let data = maintable.bookmarkTable.row( this ).data()
			
			if( data ) {
				
				let selectedCount = maintable.bookmarkTable.rows({ selected: true }).count()
				
				ipcRenderer.send('show-bookmark-menu', { row: data, selectedCount: selectedCount } )
			}
		}
	})
	
	
	//note(dgmid): show columns context menu
	
	$('body thead').on('mouseup', 'th', function(event) {
		
		if( event.which === 3 ) {
			
			if( $(this).hasClass( 'details-control' ) ) {
				
				ipcRenderer.send('show-panels-menu', '' )
			
			} else {
				
				ipcRenderer.send('show-columns-menu', '' )
			}
		}
	})	//note(dgmid): highlight focused row (keyboard navigation only, separate from Select's `selected`)

	$('#bookmarks').on('key-focus.dt', function(e, datatable, cell) {
		
		let rowNode = $(maintable.bookmarkTable.row(cell.index().row).node())
		rowNode.addClass('focused')
	})
	
	$('#bookmarks').on('key-blur.dt', function(e, datatable, cell) {
		
		let rowNode = $(maintable.bookmarkTable.row(cell.index().row).node())
		rowNode.removeClass('focused')
	})
	
	
	//note(dgmid): open url on keepress
	
	$('#bookmarks').on('key.dt', function(e, datatable, key, cell, originalEvent) {
		
		// spacebar
		if( key === 32 ) {
			
			if( !$('#add-bookmark, .col-toggle').is(":focus") ) {
				
				let data = maintable.bookmarkTable.row(cell.index().row).data()
				shell.openExternal(data[4])
			}
		}
	})
	
	
	//note(dgmid): info panel width on window resize
	
	$('#bookmarks').on('responsive-resize.dt', function() {
		
		setPanelWidth()
	})
	
	
	$('#bookmarks tbody').on('click', 'td.details-control', function() {
		
		let tr = $(this).closest('tr')
		
		toggleInfoPanel( tr )
	})
	
	
	//note(dgmid): open url on double-click
	
	$('#bookmarks tbody').on('dblclick', 'tr td:not(.details-control):not([colspan])', function() {
		
		let tr = $(this).closest('tr')
		
		let data = maintable.bookmarkTable.row(tr).data()
		shell.openExternal(data[4])
	})
	
	
	//note(dgmid): search field
	
	$('#search').keyup(function(){

		maintable.bookmarkTable.search($(this).val()).columns.adjust().responsive.recalc().draw()
	})
	
	
	//note(dgmid): toggle info panels
	
	$('#toggle-info-panel').click( function() {
		
		let toggle = $(this)
		toggle.toggleClass( 'opened' )
		
		maintable.bookmarkTable.rows( { filter : 'applied'} ).every(function() {
			
			if( toggle.hasClass( 'opened' ) ) {
				
				if(!this.child.isShown()){
					
					this.child( maintable.detailsTable(this.data()) ).show()
					$(this.node()).addClass('shown')
				}
				
			} else {
			
				if(this.child.isShown()){
					
					this.child.hide()
					$(this.node()).removeClass('shown')
				}
			}
		})
	})
})
