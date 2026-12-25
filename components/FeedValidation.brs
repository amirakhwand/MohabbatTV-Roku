' Checks a published data file before the app uses or saves it, so one broken
' entry is skipped and a broken file falls back to the next copy.

function CleanFeedFile(data as dynamic) as dynamic
    if type(data) <> "roAssociativeArray" then return invalid
    if data.version <> invalid
        if not IsText(data.version) then return invalid
        return data
    end if
    if type(data.items) <> "roArray" then return invalid

    items = []
    for each item in data.items
        if IsFeedItem(item) then items.Push(item)
    end for
    if items.Count() = 0 and data.items.Count() > 0 then return invalid

    nextPath = ""
    if IsListPath(data["next"]) then nextPath = data["next"]
    return { items: items, "next": nextPath }
end function

function IsFeedItem(item as dynamic) as boolean
    if type(item) <> "roAssociativeArray" then return false
    if not Matches(item.titleImage, "^titles/[0-9a-f]{20}\.png$") then return false
    if item.kind = invalid or not IsText(item.kind) then return false
    if item.kind = "playlist"
        return Matches(item.id, "^[A-Za-z0-9_-]+$") and IsVideoId(item.thumbId) and IsListPath(item.list)
    end if
    if item.streamUrl <> invalid and item.streamUrl <> ""
        if not IsStreamUrl(item.streamUrl) then return false
    end if
    if item.streamFormat <> invalid and item.streamFormat <> ""
        if item.streamFormat <> "mp4" and item.streamFormat <> "hls" then return false
    end if
    return (item.kind = "video" or item.kind = "short") and IsVideoId(item.id)
end function

function IsStreamUrl(value as dynamic) as boolean
    return Matches(value, "^https://[^\s]+$")
end function

function IsVideoId(value as dynamic) as boolean
    return Matches(value, "^[A-Za-z0-9_-]{11}$")
end function

function IsListPath(value as dynamic) as boolean
    return Matches(value, "^(tabs|playlists)/[A-Za-z0-9_-]+-[0-9]+\.json$")
end function

function Matches(value as dynamic, pattern as string) as boolean
    if not IsText(value) then return false
    return CreateObject("roRegex", pattern, "").IsMatch(value)
end function

function IsText(value as dynamic) as boolean
    return type(value) = "roString" or type(value) = "String"
end function
