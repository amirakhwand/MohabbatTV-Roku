sub Main(args as dynamic)
    screen = CreateObject("roSGScreen")
    port = CreateObject("roMessagePort")
    screen.SetMessagePort(port)

    input = CreateObject("roInput")
    if input <> invalid then input.SetMessagePort(port)

    memMonitor = CreateObject("roAppMemoryMonitor")
    if memMonitor <> invalid
        memMonitor.SetMessagePort(port)
        memMonitor.EnableMemoryWarningEvent(true)
    end if

    scene = screen.CreateScene("MainScene")
    screen.Show()

    if type(args) = "roAssociativeArray" and args.contentId <> invalid and args.contentId <> ""
        scene.deepLink = args
    end if

    while true
        msg = wait(0, port)
        msgType = type(msg)
        if msgType = "roSGScreenEvent"
            if msg.IsScreenClosed() then return
        else if msgType = "roInputEvent"
            if msg.IsInput()
                info = msg.GetInfo()
                if type(info) = "roAssociativeArray" and info.contentId <> invalid and info.contentId <> ""
                    scene.deepLink = info
                end if
            end if
        else if msgType = "roAppMemoryMonitorEvent"
            scene.lowMemory = true
        end if
    end while
end sub
