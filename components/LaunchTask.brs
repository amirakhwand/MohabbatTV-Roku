' Opens a video in the official YouTube app (Roku channel 837).
'
' Tries roAppManager.LaunchApp first (works on sideloaded builds where allowed),
' then falls back to local External Control (port 8060) if LaunchApp throws or
' does not switch channels. Both are for sideloaded builds, not the Roku Store.

sub init()
    m.top.functionName = "launchYouTube"
end sub

sub launchYouTube()
    videoId = m.top.videoId
    mediaType = m.top.mediaType
    if mediaType = "" then mediaType = "shortFormVideo"

    ' Quoted keys keep their capitals; YouTube expects "contentId" and "mediaType".
    params = { "contentId": videoId, "mediaType": mediaType }
    try
        appManager = CreateObject("roAppManager")
        if appManager <> invalid
            appManager.LaunchApp("837", "", params)
            ' A successful launch closes this app; wait briefly before trying fallback.
            sleep(3000)
            print "YouTube launch: LaunchApp returned but this app is still open"
        else
            print "YouTube launch: roAppManager unavailable"
        end if
    catch e
        print "YouTube launch: "; e.message
    end try

    ' Fallback: try local ECP (works if device allows local mobile-app control).
    query = "contentId=" + videoId + "&mediaType=" + mediaType
    hosts = ["127.0.0.1"]
    ip = deviceIp()
    if ip <> "" and ip <> "127.0.0.1" then hosts.Push(ip)

    for each host in hosts
        if postEcp("http://" + host + ":8060/launch/837?" + query)
            sleep(5000)
            exit for
        end if
    end for

    m.top.failed = true
end sub

function postEcp(url as string) as boolean
    port = CreateObject("roMessagePort")
    transfer = CreateObject("roUrlTransfer")
    transfer.SetMessagePort(port)
    transfer.SetUrl(url)
    if not transfer.AsyncPostFromString("") then return false
    msg = wait(3000, port)
    if type(msg) = "roUrlEvent"
        code = msg.GetResponseCode()
        print "YouTube ECP "; url; " -> HTTP "; code
        return code >= 200 and code < 300
    end if
    transfer.AsyncCancel()
    return false
end function

function deviceIp() as string
    addresses = CreateObject("roDeviceInfo").GetIPAddrs()
    if type(addresses) <> "roAssociativeArray" then return ""
    for each iface in addresses
        if addresses[iface] <> "" then return addresses[iface]
    end for
    return ""
end function
