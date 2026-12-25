sub init()
    m.top.backgroundColor = "0x0B0E10FF"
    m.top.backgroundURI = ""

    m.tabNames = ["videos", "live", "shorts", "playlists"]
    m.tabs = []
    m.grid = m.top.findNode("grid")
    m.keyHolder = m.top.findNode("keyHolder")
    m.skeleton = m.top.findNode("skeleton")
    m.message = m.top.findNode("message")
    m.more = m.top.findNode("more")
    m.backdrops = [m.top.findNode("backdrop0"), m.top.findNode("backdrop1")]
    m.frontBackdrop = 0
    m.backdropUri = ""
    m.toast = m.top.findNode("toast")
    m.playerLayer = m.top.findNode("playerLayer")
    m.video = m.top.findNode("video")
    m.holdTimer = m.top.findNode("holdTimer")
    buildTabs()

    m.tab = 0
    m.inPlaylist = false
    m.saved = invalid
    m.focusArea = "tabs"
    m.startOnVideos = true
    m.requestId = 0
    m.loading = false
    m.loadFailed = false
    m.playing = false
    m.launchSignaled = false
    m.pendingDeepLink = invalid
    m.listPath = ""
    m.nextPath = ""
    m.version = ""
    m.newVersion = ""
    m.topRow = 0

    m.grid.observeField("itemSelected", "onItemSelected")
    m.grid.observeField("itemFocused", "onItemFocused")
    m.video.observeField("state", "onVideoStateChanged")
    for each backdrop in m.backdrops
        backdrop.observeField("loadStatus", "onBackdropLoaded")
    end for
    m.top.findNode("skeletonTimer").observeField("fire", "onSkeletonTimer")
    m.top.findNode("backdropTimer").observeField("fire", "updateBackdrop")
    m.top.findNode("toastTimer").observeField("fire", "hideToast")
    m.holdTimer.observeField("fire", "onHoldTimer")
    pollTimer = m.top.findNode("pollTimer")
    pollTimer.observeField("fire", "checkForUpdates")
    pollTimer.control = "start"

    checkForUpdates()
    selectTab(0)
    focusTabs()
end sub

' ---------- Tabs ----------

sub buildTabs()
    bar = m.top.findNode("tabBar")
    for i = 0 to m.tabNames.Count() - 1
        tabNode = bar.createChild("Group")
        tabNode.translation = [i * 326, 0]
        pill = tabNode.createChild("Poster")
        pill.uri = "pkg:/images/ui/pill.9.png"
        pill.width = 310
        pill.height = 72
        label = tabNode.createChild("Poster")
        label.uri = "pkg:/images/ui/tab_" + m.tabNames[i] + ".png"
        label.width = 310
        label.height = 72
        marker = tabNode.createChild("Rectangle")
        marker.width = 246
        marker.height = 6
        marker.translation = [32, 66]
        marker.color = "0x4CC9DBFF"
        m.tabs.Push({ pill: pill, label: label, marker: marker })
    end for
end sub

sub drawTabs()
    for i = 0 to m.tabs.Count() - 1
        tabNode = m.tabs[i]
        tabNode.pill.visible = (i = m.tab)
        tabNode.marker.visible = (i = m.tab and m.focusArea <> "tabs")
        if i = m.tab and m.focusArea = "tabs"
            tabNode.pill.blendColor = "0x4CC9DBFF"
            tabNode.label.blendColor = "0x0B0E10FF"
        else if i = m.tab
            tabNode.pill.blendColor = "0x2B3438FF"
            tabNode.label.blendColor = "0xFFFFFFFF"
        else
            tabNode.label.blendColor = "0xAEB8BCFF"
        end if
    end for
end sub

sub selectTab(index as integer)
    if m.toast.visible then hideToast()
    m.tab = index
    drawTabs()
    configureGrid(m.tabNames[index] = "shorts")
    loadList(currentTabPath(), "replace")
end sub

function currentTabPath() as string
    return "tabs/" + m.tabNames[m.tab] + "-0.json"
end function

sub configureGrid(isShorts as boolean)
    m.columns = 4
    m.rows = 2
    size = [408, 332]
    if isShorts
        m.columns = 5
        m.rows = 1
        size = [320, 671]
    end if
    m.nextPath = ""
    m.grid.content = CreateObject("roSGNode", "ContentNode")
    m.grid.numColumns = m.columns
    m.grid.numRows = m.rows
    m.grid.itemSize = size
    m.grid.itemSpacing = [32, 32]

    m.skeleton.removeChildrenIndex(m.skeleton.getChildCount(), 0)
    for i = 0 to m.columns * m.rows - 1
        x = (i mod m.columns) * (size[0] + 32)
        y = (i \ m.columns) * (size[1] + 32)
        addSkeletonBlock(x, y, size[0], size[1] - 102)
        barWidth = Int(size[0] * 0.7)
        addSkeletonBlock(x + size[0] - barWidth, y + size[1] - 86, barWidth, 24)
    end for
end sub

sub addSkeletonBlock(x as integer, y as integer, width as integer, height as integer)
    block = m.skeleton.createChild("Rectangle")
    block.color = "0x2B3438FF"
    block.width = width
    block.height = height
    block.translation = [x, y]
end sub

' ---------- Lists ----------

' mode: "replace" starts a new list, "append" adds its next page, and "refresh"
' swaps in a newer copy while the viewer keeps browsing the current one.
sub loadList(path as string, mode as string)
    m.requestId = m.requestId + 1
    m.loading = true
    m.loadMode = mode
    if mode = "replace"
        m.listPath = path
        m.nextPath = ""
        m.loadFailed = false
        m.message.visible = false
        m.top.findNode("skeletonTimer").control = "start"
    end if
    updateMore()
    task = CreateObject("roSGNode", "ContentTask")
    task.path = path
    task.requestId = m.requestId
    task.observeField("done", "onListLoaded")
    task.control = "run"
    m.listTask = task
end sub

sub onSkeletonTimer()
    m.skeleton.visible = (m.loading and contentCount() = 0)
end sub

sub onListLoaded(event as object)
    task = event.getRoSGNode()
    if task.requestId <> m.requestId then return
    m.loading = false
    stopSkeleton()

    if m.loadMode = "append"
        ' A failed page keeps nextPath, so moving on or pressing Down tries it again.
        if task.content <> invalid
            m.nextPath = task.nextPath
            m.grid.content.appendChildren(task.content.getChildren(-1, 0))
        end if
        updateMore()
        return
    end if

    if m.loadMode = "refresh"
        if task.isLive and task.content <> invalid and canRefresh() then applyRefresh(task)
        updateMore()
        return
    end if

    if task.content = invalid or task.content.getChildCount() = 0
        m.loadFailed = (task.content = invalid)
        showMessage()
        if m.focusArea = "grid" and not m.inPlaylist then focusTabs()
        signalLaunchComplete()
        return
    end if

    m.nextPath = task.nextPath
    m.grid.content = task.content
    m.topRow = 0
    m.grid.jumpToItem = 0
    if not m.playing and (m.startOnVideos or m.focusArea = "grid") then focusGrid()
    m.startOnVideos = false
    updateBackdrop()
    updateMore()
    signalLaunchComplete()
    tryPendingDeepLink()
end sub

sub signalLaunchComplete()
    if m.launchSignaled then return
    m.launchSignaled = true
    m.top.signalBeacon("AppLaunchComplete")
end sub

' Viewers deep in a list keep their place. They get the new list on their next
' tab change, because every tab change loads fresh data.
function canRefresh() as boolean
    return not m.playing and not m.inPlaylist and not m.loading and contentCount() > 0 and m.grid.itemFocused < 30
end function

sub applyRefresh(task as object)
    ' Read the position now, because the viewer may have moved during the request.
    focused = focusedItem()
    index = 0
    children = task.content.getChildren(-1, 0)
    for i = 0 to children.Count() - 1
        if focused <> invalid and children[i].itemId = focused.itemId
            index = i
            exit for
        end if
    end for
    if children.Count() = 0 then return
    m.version = m.newVersion
    m.nextPath = task.nextPath
    m.grid.content = task.content
    m.topRow = index \ m.columns
    m.grid.jumpToItem = index
    updateBackdrop()
end sub

sub stopSkeleton()
    m.top.findNode("skeletonTimer").control = "stop"
    m.skeleton.visible = false
end sub

sub showMessage()
    name = "empty"
    if m.loadFailed then name = "load_error"
    m.message.uri = "pkg:/images/ui/message_" + name + ".png"
    m.message.visible = true
    clearBackdrop()
end sub

' The arrow that shows the list continues below the last visible row.
sub updateMore()
    lastRow = (contentCount() - 1) \ m.columns
    focused = m.grid.itemFocused
    if focused < 0 then focused = 0
    row = focused \ m.columns
    ' The grid scrolls only when focus leaves the visible rows.
    if row < m.topRow then m.topRow = row
    if row > m.topRow + m.rows - 1 then m.topRow = row - m.rows + 1
    hasMore = (m.topRow + m.rows - 1 < lastRow) or m.nextPath <> ""
    m.more.visible = (contentCount() > 0 and hasMore and not m.toast.visible)
end sub

function contentCount() as integer
    if m.grid.content = invalid then return 0
    return m.grid.content.getChildCount()
end function

function focusedItem() as object
    if contentCount() = 0 then return invalid
    index = m.grid.itemFocused
    if index < 0 then index = 0
    return m.grid.content.getChild(index)
end function

sub onItemFocused()
    timer = m.top.findNode("backdropTimer")
    timer.control = "stop"
    timer.control = "start"

    remaining = contentCount() - m.grid.itemFocused
    if remaining <= 2 * m.columns and m.nextPath <> "" and not m.loading
        loadList(m.nextPath, "append")
    end if
    updateMore()
end sub

sub onItemSelected()
    item = m.grid.content.getChild(m.grid.itemSelected)
    if item = invalid then return
    if item.kind = "playlist"
        openPlaylist(item)
    else
        playItem(item)
    end if
end sub

sub openPlaylist(item as object)
    if m.toast.visible then hideToast()
    m.saved = { content: m.grid.content, focus: m.grid.itemFocused, nextPath: m.nextPath, listPath: m.listPath }
    m.inPlaylist = true
    m.top.findNode("playlistTitle").uri = item.titleUri
    m.top.findNode("playlistHeader").visible = true
    m.top.findNode("tabBar").visible = false
    m.nextPath = ""
    m.grid.content = CreateObject("roSGNode", "ContentNode")
    ' The empty grid can't take keys, so keyHolder has focus until videos arrive.
    m.keyHolder.setFocus(true)
    loadList(item.listPath, "replace")
end sub

sub closePlaylist()
    m.requestId = m.requestId + 1
    m.loading = false
    m.loadFailed = false
    stopSkeleton()
    m.message.visible = false
    m.inPlaylist = false
    m.top.findNode("playlistHeader").visible = false
    m.top.findNode("tabBar").visible = true
    ' Paths first: changing the content can trigger a next-page load.
    m.nextPath = m.saved.nextPath
    m.listPath = m.saved.listPath
    m.grid.content = m.saved.content
    m.topRow = m.saved.focus \ m.columns
    m.grid.jumpToItem = m.saved.focus
    m.saved = invalid
    focusGrid()
    updateBackdrop()
    updateMore()
end sub

' ---------- Backdrop ----------

sub updateBackdrop()
    item = focusedItem()
    if item = invalid or item.HDPosterUrl = m.backdropUri then return
    m.backdropUri = item.HDPosterUrl
    settleBackdrops()

    incoming = m.backdrops[1 - m.frontBackdrop]
    if item.kind = "short"
        ' Clip pictures have black side bars, so enlarge until only the clip shows.
        incoming.width = 4553
        incoming.height = 3415
        incoming.translation = [-1317, -1167]
    else
        incoming.width = 1920
        incoming.height = 1080
        incoming.translation = [0, 0]
    end if
    if incoming.uri = m.backdropUri and incoming.loadStatus = "ready"
        fadeToIncoming()
    else
        incoming.uri = m.backdropUri
    end if
end sub

sub onBackdropLoaded()
    incoming = m.backdrops[1 - m.frontBackdrop]
    if m.backdropUri <> "" and incoming.uri = m.backdropUri and incoming.loadStatus = "ready" then fadeToIncoming()
end sub

sub fadeToIncoming()
    outgoing = m.frontBackdrop
    m.frontBackdrop = 1 - outgoing
    m.top.findNode("fadeIn").fieldToInterp = "backdrop" + m.frontBackdrop.ToStr() + ".opacity"
    fadeOut = m.top.findNode("fadeOut")
    fadeOut.fieldToInterp = "backdrop" + outgoing.ToStr() + ".opacity"
    fadeOut.keyValue = [m.backdrops[outgoing].opacity, 0]
    m.top.findNode("backdropFade").control = "start"
end sub

' Ends any fade at its final state, so the hidden layer is free to load into.
sub settleBackdrops()
    m.top.findNode("backdropFade").control = "stop"
    m.backdrops[1 - m.frontBackdrop].opacity = 0
    if m.backdrops[m.frontBackdrop].uri <> "" then m.backdrops[m.frontBackdrop].opacity = 1
end sub

sub clearBackdrop()
    m.top.findNode("backdropTimer").control = "stop"
    m.top.findNode("backdropFade").control = "stop"
    m.backdropUri = ""
    for each backdrop in m.backdrops
        backdrop.opacity = 0
        backdrop.uri = ""
    end for
end sub

' ---------- Playback ----------

sub playItem(item as object)
    if item = invalid then return
    url = item.streamUrl
    if url = "" and StreamBaseUrl() <> ""
        url = StreamBaseUrl() + "videos/" + item.itemId + ".mp4"
    end if
    if url = ""
        showToast("unavailable")
        m.top.findNode("toastTimer").control = "start"
        return
    end if
    isLive = (not m.inPlaylist and m.tabNames[m.tab] = "live")
    playStream(url, item.streamFormat, isLive, item.HDPosterUrl)
end sub

sub playStream(url as string, streamFormat as string, isLive as boolean, posterUrl as string)
    hideToast()
    content = CreateObject("roSGNode", "ContentNode")
    content.url = url
    if streamFormat <> ""
        content.streamFormat = streamFormat
    else
        content.streamFormat = "mp4"
    end if
    content.live = isLive
    if posterUrl <> "" then content.HDPosterUrl = posterUrl

    m.playing = true
    m.video.content = content
    m.playerLayer.visible = true
    m.video.setFocus(true)
    m.video.control = "play"
end sub

sub closePlayer()
    if not m.playing then return
    m.playing = false
    m.video.control = "stop"
    m.video.content = invalid
    m.playerLayer.visible = false
    if contentCount() > 0
        focusGrid()
    else
        focusTabs()
    end if
end sub

sub onVideoStateChanged()
    if not m.playing then return
    state = m.video.state
    if state = "finished"
        closePlayer()
    else if state = "error"
        print "Video playback error: "; m.video.errorCode; " "; m.video.errorMsg
        closePlayer()
        showToast("play_error")
        m.top.findNode("toastTimer").control = "start"
    end if
end sub

sub showToast(name as string)
    m.top.findNode("toastTimer").control = "stop"
    m.top.findNode("toastText").uri = "pkg:/images/ui/toast_" + name + ".png"
    m.toast.visible = true
    updateMore()
end sub

sub hideToast()
    m.toast.visible = false
    updateMore()
end sub

' ---------- Deep linking & memory ----------

sub onDeepLink()
    args = m.top.deepLink
    if type(args) <> "roAssociativeArray" then return
    contentId = args.contentId
    if not IsVideoId(contentId) then return
    m.pendingDeepLink = {
        contentId: contentId,
        isLive: (args.mediaType = "live")
    }
    tryPendingDeepLink()
end sub

sub tryPendingDeepLink()
    if m.pendingDeepLink = invalid then return
    targetId = m.pendingDeepLink.contentId
    isLive = m.pendingDeepLink.isLive

    if m.grid.content <> invalid
        children = m.grid.content.getChildren(-1, 0)
        for each child in children
            if child.itemId = targetId and child.streamUrl <> ""
                m.pendingDeepLink = invalid
                playStream(child.streamUrl, child.streamFormat, isLive, child.HDPosterUrl)
                return
            end if
        end for
    end if

    if StreamBaseUrl() <> ""
        m.pendingDeepLink = invalid
        url = StreamBaseUrl() + "videos/" + targetId + ".mp4"
        poster = "https://i.ytimg.com/vi/" + targetId + "/mqdefault.jpg"
        playStream(url, "mp4", isLive, poster)
    end if
end sub

sub onLowMemory()
    clearBackdrop()
end sub

' ---------- Automatic updates ----------

sub checkForUpdates()
    task = CreateObject("roSGNode", "ContentTask")
    task.path = "feed.json"
    task.observeField("done", "onFeedChecked")
    task.control = "run"
    m.pollTask = task
end sub

sub onFeedChecked(event as object)
    version = event.getRoSGNode().version
    if version = "" or version = m.version then return
    if m.version = ""
        m.version = version
        return
    end if

    ' m.version changes only once the new list is showing, so a refresh that
    ' can't run or doesn't finish is tried again at the next check.
    m.newVersion = version
    if canRefresh()
        loadList(currentTabPath(), "refresh")
    else if contentCount() = 0 and not m.inPlaylist and not m.loading
        m.version = version
        loadList(currentTabPath(), "replace")
    end if
end sub

' ---------- Remote control ----------

sub focusTabs()
    m.focusArea = "tabs"
    drawTabs()
    m.keyHolder.setFocus(true)
end sub

sub focusGrid()
    m.focusArea = "grid"
    drawTabs()
    m.grid.setFocus(true)
end sub

' A grid that shows one row ignores Up and Down, so the scene moves it.
' Returns false when there is no row in that direction.
function moveRow(direction as integer) as boolean
    if m.rows > 1 or contentCount() = 0 then return false
    lastItem = contentCount() - 1
    row = m.grid.itemFocused \ m.columns + direction
    if row < 0 or row > lastItem \ m.columns then return false
    target = m.grid.itemFocused + direction * m.columns
    if target > lastItem then target = lastItem
    ' animateToItem is slow, and presses made before it ends start from the old row.
    m.grid.jumpToItem = target
    return true
end function

' Roku sends one press however long a key is held, so a timer repeats the move.
sub startHold(direction as integer)
    m.holdDirection = direction
    m.holdTimer.duration = 0.5
    m.holdTimer.control = "start"
end sub

sub onHoldTimer()
    if m.focusArea <> "grid" then return
    ' At the last loaded row, keep waiting if the next page is on its way.
    if moveRow(m.holdDirection) or (m.holdDirection = 1 and m.rows = 1 and m.loading)
        m.holdTimer.duration = 0.2
        m.holdTimer.control = "start"
    end if
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    m.holdTimer.control = "stop"
    if not press then return false
    m.startOnVideos = false

    if m.playing
        if key = "back"
            closePlayer()
            return true
        end if
        return false
    end if

    if key = "OK" and m.loadFailed
        loadList(m.listPath, "replace")
        return true
    end if

    if m.focusArea = "tabs"
        if key = "right" and m.tab < m.tabNames.Count() - 1
            selectTab(m.tab + 1)
            return true
        else if key = "left" and m.tab > 0
            selectTab(m.tab - 1)
            return true
        else if (key = "down" or key = "OK") and contentCount() > 0
            focusGrid()
            return true
        end if
        return false
    end if

    if key = "back" and m.inPlaylist
        closePlaylist()
        return true
    else if key = "up" and moveRow(-1)
        startHold(-1)
        return true
    else if key = "down" and moveRow(1)
        startHold(1)
        return true
    else if (key = "up" or key = "back") and not m.inPlaylist
        focusTabs()
        return true
    else if key = "down" and m.nextPath <> "" and not m.loading
        loadList(m.nextPath, "append")
        return true
    end if
    return false
end function
