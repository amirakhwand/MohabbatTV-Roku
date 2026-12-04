sub init()
    m.placeholder = m.top.findNode("placeholder")
    m.thumb = m.top.findNode("thumb")
    m.focusMarks = m.top.findNode("focusMarks")
    m.ring = m.top.findNode("ring")
    m.badge = m.top.findNode("badge")
    m.title = m.top.findNode("title")
end sub

sub onContent()
    content = m.top.itemContent
    if content = invalid then return
    m.thumb.uri = content.HDPosterUrl
    m.title.uri = content.titleUri
    badge = "play"
    if content.kind = "playlist" then badge = "list"
    m.badge.uri = "pkg:/images/ui/badge_" + badge + ".png"
end sub

sub onFocus()
    if m.top.gridHasFocus
        m.focusMarks.opacity = m.top.focusPercent
    else
        m.focusMarks.opacity = 0
    end if
end sub

sub onLayout()
    ' Title images are always 92px tall, and 10px separates them from the picture.
    width = m.top.width
    thumbHeight = m.top.height - 102
    for each node in [m.placeholder, m.thumb, m.ring]
        node.width = width
        node.height = thumbHeight
    end for
    m.badge.translation = [width - 80, thumbHeight - 80]
    m.title.width = width
    m.title.height = 92
    m.title.translation = [0, thumbHeight + 10]
end sub
