' Opens a video in the official YouTube app (Roku channel 837).
'
' Roku OS ignores External Control (port 8060) requests sent by an app, so this
' uses roAppManager.LaunchApp. Roku no longer documents that call and blocks it
' in store apps, so it suits a sideloaded build only.

sub init()
    m.top.functionName = "launchYouTube"
end sub

sub launchYouTube()
    ' Quoted keys keep their capitals; YouTube expects "contentId".
    params = { "contentId": m.top.videoId, "mediaType": "shortFormVideo" }
    try
        CreateObject("roAppManager").LaunchApp("837", "", params)
        ' A successful launch closes this app, so still running means it failed.
        sleep(8000)
        print "YouTube launch: LaunchApp returned but this app is still open"
    catch e
        print "YouTube launch: "; e.message
    end try
    m.top.failed = true
end sub
